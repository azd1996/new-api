package prommetrics

import (
	"net/http"
	"sync"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

var (
	once     sync.Once
	registry *prometheus.Registry

	httpRequests     *prometheus.CounterVec
	httpDuration     *prometheus.HistogramVec
	relayRequests    *prometheus.CounterVec
	promptTokens     *prometheus.CounterVec
	completionTokens *prometheus.CounterVec
	relayDuration    *prometheus.HistogramVec
	relayTtft        *prometheus.HistogramVec
	proxyTtft        *prometheus.HistogramVec
	proxyTokenSpeed  *prometheus.HistogramVec
	proxyConnect     *prometheus.HistogramVec
	quotaUsed        *prometheus.CounterVec
	quotaPerUnit     prometheus.Gauge
	errorsTotal      *prometheus.CounterVec
	// Reporting-only settlement amounts (quota units; never affect billing).
	// channel/customer are monotonic non-negative counters; profit can decrease
	// (customer discount below channel cost) so it is a gauge.
	channelStatQuota  *prometheus.CounterVec
	customerStatQuota *prometheus.CounterVec
	profitQuota       *prometheus.GaugeVec

	// Model-drift counters over settled (successful) relay requests. requests is
	// the denominator (every settled request), mismatch the numerator (upstream
	// returned a model matching neither the requested nor upstream model). The
	// rate is derived in the metrics backend as mismatch/requests. Labelled by the
	// client-requested model, group and channel; failures are not counted.
	driftRequests *prometheus.CounterVec
	driftMismatch *prometheus.CounterVec

	// Claude stream usage check counters over settled relay requests. requests
	// is the denominator (streams that delivered both message_start and
	// message_delta). tampered counts streams whose message_delta input usage
	// differs from message_start; unreported counts streams whose message_delta
	// left out or zeroed input usage that message_start reported. One request
	// can count in both. Labelled by the client-requested model, group and
	// channel.
	usageCheckRequests   *prometheus.CounterVec
	usageCheckTampered   *prometheus.CounterVec
	usageCheckUnreported *prometheus.CounterVec

	// Adjustment-guard counters. guard400 counts upstream 400 responses that
	// occurred while a recently changed customer adjustment was in effect
	// (whether or not it caused the 400); guardRetry counts the outcomes of the
	// one-shot retry that replays the request without those rules.
	adjustmentGuard400   *prometheus.CounterVec
	adjustmentGuardRetry *prometheus.CounterVec

	// Upstream response-header detection counters. attempts is the denominator:
	// one per relay attempt whose channel rule matched the request endpoint and
	// stream mode. checks is the numerator: one per configured header per
	// attempt, labelled by the final detection status.
	upstreamResponseHeaderAttempts *prometheus.CounterVec
	upstreamResponseHeaderChecks   *prometheus.CounterVec

	// errorHighCardLabels gates the high-cardinality error labels (model and
	// customer). When false their values are blanked so a large model/customer
	// space cannot explode the error metric's series count.
	errorHighCardLabels = true
)

// Gateway-minus-upstream timing deltas, recorded only when the upstream
// reports its own invocation metrics (e.g. AWS Bedrock).
var (
	relayTtftUpstreamDelta     *prometheus.HistogramVec
	relayDurationUpstreamDelta *prometheus.HistogramVec

	// upstreamDeltaBuckets covers gateway-minus-upstream timing deltas. The
	// mass is expected near zero; negative bounds distinguish upstream-reported
	// time from gateway-observed time. Values above the largest explicit bucket
	// fall into the automatic +Inf bucket (count/sum stay exact, only quantile
	// resolution saturates), so the tail is sized for slow-gateway outliers.
	upstreamDeltaBuckets = []float64{-30, -10, -5, -2, -1, -0.5, -0.2, -0.1, -0.05, 0, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600}
)

// Init registers all collectors into a dedicated registry. It is safe to call
// multiple times; only the first call takes effect. Init is only invoked when
// metrics export is enabled, so an unset registry means "disabled".
func Init() {
	once.Do(func() {
		registry = prometheus.NewRegistry()
		httpRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_http_requests_total",
			Help: "Total number of HTTP requests handled.",
		}, []string{"method", "path", "status"})
		httpDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "newapi_http_request_duration_seconds",
			Help:    "HTTP request latency in seconds.",
			Buckets: prometheus.DefBuckets,
		}, []string{"method", "path"})
		relayRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_relay_requests_total",
			Help: "Total number of relay requests by result.",
		}, []string{"model", "group", "channel", "result"})
		promptTokens = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_relay_prompt_tokens_total",
			Help: "Total prompt tokens consumed by relay requests.",
		}, []string{"model", "group", "channel"})
		completionTokens = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_relay_completion_tokens_total",
			Help: "Total completion tokens consumed by relay requests.",
		}, []string{"model", "group", "channel"})
		relayDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "newapi_relay_duration_seconds",
			Help:    "Upstream relay latency in seconds.",
			Buckets: []float64{0.5, 1, 2, 5, 10, 20, 30, 60, 120},
		}, []string{"model", "group", "channel"})
		relayTtft = prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "newapi_relay_ttft_seconds",
			Help:    "Upstream relay time-to-first-token in seconds (streaming responses only).",
			Buckets: []float64{0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60},
		}, []string{"model", "group", "channel"})
		relayTtftUpstreamDelta = prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "newapi_relay_ttft_upstream_delta_seconds",
			Help:    "Gateway-observed streaming TTFT minus upstream-reported first-byte latency (AWS Bedrock invocation metrics), in seconds; positive means the gateway added time.",
			Buckets: upstreamDeltaBuckets,
		}, []string{"model", "group", "channel"})
		relayDurationUpstreamDelta = prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "newapi_relay_duration_upstream_delta_seconds",
			Help:    "Gateway-observed total duration minus upstream-reported invocation latency (AWS Bedrock invocation metrics), in seconds; positive means the gateway added time.",
			Buckets: upstreamDeltaBuckets,
		}, []string{"model", "group", "channel"})
		proxyTtft = prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "newapi_proxy_ttft_seconds",
			Help:    "Streaming time-to-first-token in seconds per outbound proxy alias, for TTFT-aware proxy routing.",
			Buckets: []float64{0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60},
		}, []string{"channel", "proxy", "model"})
		proxyTokenSpeed = prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "newapi_proxy_prompt_tokens_per_ttft_second",
			Help:    "Prompt tokens divided by streaming time-to-first-token (tokens/sec) per outbound proxy alias; a rough transport-speed signal for large prompts.",
			Buckets: []float64{10, 50, 100, 250, 500, 1000, 2500, 5000, 10000},
		}, []string{"channel", "proxy", "model"})
		proxyConnect = prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "newapi_proxy_connect_seconds",
			Help:    "Connection establish latency (dial + TLS) in seconds per outbound proxy alias. Model-independent. Separate from the in-memory routing stats; a histogram for dashboards.",
			Buckets: []float64{0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10},
		}, []string{"channel", "proxy"})
		quotaUsed = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_relay_quota_used_total",
			Help: "Total quota (internal unit) consumed by relay requests.",
		}, []string{"model", "group", "channel"})
		quotaPerUnit = prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "newapi_quota_per_unit",
			Help: "Quota units per 1 USD; divide quota by this value to get the amount in USD.",
		})
		errorsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_error_total",
			Help: "Total upstream/relay errors by detailed-error short name, attribution and request dimensions.",
		}, []string{"short_name", "attribution", "model", "channel", "status", "protocol", "stream", "customer"})
		channelStatQuota = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_channel_stat_quota_total",
			Help: "Reporting-only channel-discounted amount in quota units (divide by newapi_quota_per_unit for USD). Never affects billing.",
		}, []string{"model", "group", "channel"})
		customerStatQuota = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_customer_stat_quota_total",
			Help: "Reporting-only customer-discounted amount in quota units, for requests with a decoded customer. Never affects billing.",
		}, []string{"model", "group", "channel"})
		profitQuota = prometheus.NewGaugeVec(prometheus.GaugeOpts{
			Name: "newapi_profit_quota",
			Help: "Reporting-only cumulative profit in quota units (customer-discounted minus channel-discounted) over customer-bearing requests; may decrease and resets on restart.",
		}, []string{"model", "group", "channel"})
		driftRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_drift_requests_total",
			Help: "Total settled relay requests scanned for model drift (denominator), by client-requested model, group, channel and customer API key.",
		}, []string{"model", "group", "channel", "api_key"})
		driftMismatch = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_drift_mismatch_total",
			Help: "Settled relay requests whose upstream returned model matched neither the requested nor upstream model (numerator), by client-requested model, group, channel and customer API key.",
		}, []string{"model", "group", "channel", "api_key"})
		usageCheckRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_usage_check_total",
			Help: "Settled Claude stream requests whose message_start and message_delta input usage were compared (denominator), by client-requested model, group and channel.",
		}, []string{"model", "group", "channel"})
		usageCheckTampered = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_usage_tampered_total",
			Help: "Settled Claude stream requests whose message_delta reported input usage different from message_start, by client-requested model, group and channel.",
		}, []string{"model", "group", "channel"})
		usageCheckUnreported = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_usage_unreported_total",
			Help: "Settled Claude stream requests whose message_delta left out or zeroed input usage that message_start reported, by client-requested model, group and channel.",
		}, []string{"model", "group", "channel"})
		adjustmentGuard400 = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_adjustment_guard_400_total",
			Help: "Upstream 400 responses while a recently changed customer adjustment was in effect, by customer, channel and adjustment. The adjustment may or may not be the cause.",
		}, []string{"customer", "channel", "adjustment"})
		adjustmentGuardRetry = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_adjustment_guard_retry_total",
			Help: "Outcomes of adjustment-guard retries that replayed a request without its recently changed rules. outcome is retry_success, retry_failed or skipped_response_started.",
		}, []string{"customer", "channel", "adjustment", "outcome"})
		upstreamResponseHeaderAttempts = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_upstream_response_header_attempts_total",
			Help: "Relay attempts whose channel response-header rule matched the request endpoint and stream mode, by channel, endpoint and mode. Each retry counts as one attempt.",
		}, []string{"channel", "endpoint", "mode"})
		upstreamResponseHeaderChecks = prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "newapi_upstream_response_header_total",
			Help: "Final upstream response-header detection result per attempt, by channel, endpoint, mode, header and status (received, missing, unavailable).",
		}, []string{"channel", "endpoint", "mode", "header", "status"})
		registry.MustRegister(httpRequests, httpDuration, relayRequests,
			promptTokens, completionTokens, relayDuration, relayTtft, relayTtftUpstreamDelta, relayDurationUpstreamDelta,
			proxyTtft, proxyTokenSpeed, proxyConnect, quotaUsed, quotaPerUnit, errorsTotal,
			channelStatQuota, customerStatQuota, profitQuota, driftRequests, driftMismatch,
			usageCheckRequests, usageCheckTampered, usageCheckUnreported,
			adjustmentGuard400, adjustmentGuardRetry,
			upstreamResponseHeaderAttempts, upstreamResponseHeaderChecks)
	})
}

// SetErrorHighCardLabels toggles whether the error metric carries real model
// and customer label values. Disable it when those spaces are large enough to
// risk a Prometheus cardinality blow-up; the label names stay present (with
// empty values) so the series schema is stable either way.
func SetErrorHighCardLabels(enabled bool) {
	errorHighCardLabels = enabled
}

// RecordError records one error occurrence. shortName / attribution are the
// admin-configured category / attribution ("" becomes "uncategorized"); the
// remaining labels describe the request. No-op when metrics are disabled.
func RecordError(shortName, attribution, model, channel, status, protocol, stream, customer string) {
	if registry == nil {
		return
	}
	if shortName == "" {
		shortName = "uncategorized"
	}
	if attribution == "" {
		attribution = "uncategorized"
	}
	if !errorHighCardLabels {
		model = ""
		customer = ""
	}
	errorsTotal.WithLabelValues(shortName, attribution, model, channel, status, protocol, stream, customer).Inc()
}

// Enabled reports whether metrics collection is active.
func Enabled() bool {
	return registry != nil
}

// RecordAdjustmentGuard400 counts one upstream 400 observed while a recently
// changed customer adjustment was in effect. adjustment is the adjustment
// token. No-op when metrics are disabled.
func RecordAdjustmentGuard400(customer, channel, adjustment string) {
	if registry == nil {
		return
	}
	adjustmentGuard400.WithLabelValues(customer, channel, adjustment).Inc()
}

// RecordAdjustmentGuardRetry counts the outcome of one adjustment-guard retry.
// outcome is retry_success, retry_failed or skipped_response_started. No-op
// when metrics are disabled.
func RecordAdjustmentGuardRetry(customer, channel, adjustment, outcome string) {
	if registry == nil {
		return
	}
	adjustmentGuardRetry.WithLabelValues(customer, channel, adjustment, outcome).Inc()
}

// RecordUpstreamResponseHeaderAttempt counts one relay attempt whose channel
// rule matched upstream response-header detection. endpoint is messages,
// chat_completions or responses; mode is stream or non_stream. No-op when
// metrics are disabled.
func RecordUpstreamResponseHeaderAttempt(channel, endpoint, mode string) {
	if registry == nil {
		return
	}
	upstreamResponseHeaderAttempts.WithLabelValues(channel, endpoint, mode).Inc()
}

// RecordUpstreamResponseHeader counts the final detection result of one
// configured header on one relay attempt. status is received, missing or
// unavailable. No-op when metrics are disabled.
func RecordUpstreamResponseHeader(channel, endpoint, mode, header, status string) {
	if registry == nil {
		return
	}
	upstreamResponseHeaderChecks.WithLabelValues(channel, endpoint, mode, header, status).Inc()
}

// Handler returns an HTTP handler that serves the metrics registry.
func Handler() http.Handler {
	return promhttp.HandlerFor(registry, promhttp.HandlerOpts{})
}

// SetQuotaPerUnit publishes the quota-per-USD conversion base so dashboards can
// convert consumed quota into a monetary amount.
func SetQuotaPerUnit(v float64) {
	if registry == nil {
		return
	}
	quotaPerUnit.Set(v)
}

// RecordRelay records one relay settlement sample. model/group/channel/tokens/
// quota are all finalized at the billing settlement point. ttftSeconds is the
// streaming time-to-first-token (0 for non-streaming or when no response was
// observed) and is only recorded when positive. When metrics are disabled this
// returns immediately with zero overhead.
func RecordRelay(model, group, channel, result string,
	promptTk, completionTk int, durationSeconds float64, quota int, ttftSeconds float64) {
	if registry == nil {
		return
	}
	relayRequests.WithLabelValues(model, group, channel, result).Inc()
	if promptTk > 0 {
		promptTokens.WithLabelValues(model, group, channel).Add(float64(promptTk))
	}
	if completionTk > 0 {
		completionTokens.WithLabelValues(model, group, channel).Add(float64(completionTk))
	}
	if durationSeconds > 0 {
		relayDuration.WithLabelValues(model, group, channel).Observe(durationSeconds)
	}
	if ttftSeconds > 0 {
		relayTtft.WithLabelValues(model, group, channel).Observe(ttftSeconds)
	}
	if quota > 0 {
		quotaUsed.WithLabelValues(model, group, channel).Add(float64(quota))
	}
}

// RecordRelayUpstreamDelta records the gateway-minus-upstream timing deltas for
// one relay whose upstream reports its own invocation metrics (AWS Bedrock).
// ttftSeconds is the gateway-observed streaming time-to-first-token (0 when
// unavailable), durationSeconds is the gateway-observed total request duration,
// and upstreamFirstByteMs / upstreamInvocationMs are the upstream-reported
// values. Each delta is skipped when either side of the comparison is missing
// (<= 0). No-op when metrics are disabled.
func RecordRelayUpstreamDelta(model, group, channel string, ttftSeconds, durationSeconds float64, upstreamFirstByteMs, upstreamInvocationMs int64) {
	if registry == nil {
		return
	}
	if ttftSeconds > 0 && upstreamFirstByteMs > 0 {
		relayTtftUpstreamDelta.WithLabelValues(model, group, channel).Observe(ttftSeconds - float64(upstreamFirstByteMs)/1000)
	}
	if durationSeconds > 0 && upstreamInvocationMs > 0 {
		relayDurationUpstreamDelta.WithLabelValues(model, group, channel).Observe(durationSeconds - float64(upstreamInvocationMs)/1000)
	}
}

// RecordProxyTtft records one streaming TTFT sample attributed to the outbound
// proxy alias that served the request, for TTFT-aware proxy routing dashboards.
// ttftSeconds must be positive. When tokenSpeed is positive (prompt_tokens /
// ttftSeconds), it is also recorded as a rough proxy transport-speed signal for
// large prompts. No-op when metrics are disabled.
func RecordProxyTtft(channel, proxy, model string, ttftSeconds, tokenSpeed float64) {
	if registry == nil || ttftSeconds <= 0 {
		return
	}
	proxyTtft.WithLabelValues(channel, proxy, model).Observe(ttftSeconds)
	if tokenSpeed > 0 {
		proxyTokenSpeed.WithLabelValues(channel, proxy, model).Observe(tokenSpeed)
	}
}

// RecordProxyConnect records one connection-establish latency sample (dial +
// TLS) attributed to the outbound proxy alias. Model-independent (labelled by
// channel + proxy only). seconds must be positive. No-op when metrics disabled.
func RecordProxyConnect(channel, proxy string, seconds float64) {
	if registry == nil || seconds <= 0 {
		return
	}
	proxyConnect.WithLabelValues(channel, proxy).Observe(seconds)
}

// RecordStatAmounts records the reporting-only settlement amounts (quota units)
// for one relay: the channel-discounted amount, and—when the request carried a
// decoded customer—the customer-discounted amount and the profit (customer
// minus channel, which may be negative). These never affect billing. No-op when
// metrics are disabled.
func RecordStatAmounts(model, group, channel string, hasCustomer bool, channelStat, customerStat int) {
	if registry == nil {
		return
	}
	if channelStat > 0 {
		channelStatQuota.WithLabelValues(model, group, channel).Add(float64(channelStat))
	}
	if hasCustomer {
		if customerStat > 0 {
			customerStatQuota.WithLabelValues(model, group, channel).Add(float64(customerStat))
		}
		profitQuota.WithLabelValues(model, group, channel).Add(float64(customerStat - channelStat))
	}
}

// RecordDrift records one settled relay request for the model-drift counters.
// model is the client-requested model, group the group used, channel the
// upstream channel id and apiKey the customer API key ID resolved for the
// request. requests is always incremented; mismatch is additionally incremented
// when the upstream returned model matched neither the requested nor upstream
// model. Failed requests are not recorded (call this only on the success
// settlement path). No-op when metrics are disabled.
func RecordDrift(model, group, channel, apiKey string, mismatch bool) {
	if registry == nil {
		return
	}
	driftRequests.WithLabelValues(model, group, channel, apiKey).Inc()
	if mismatch {
		driftMismatch.WithLabelValues(model, group, channel, apiKey).Inc()
	}
}

// RecordUsageCheck records one settled Claude stream whose message_start and
// message_delta input usage were compared. requests is always incremented;
// tampered and unreported are incremented when the comparison found that kind
// of difference. Call it only for streams that delivered both events. No-op
// when metrics are disabled.
func RecordUsageCheck(model, group, channel string, tampered, unreported bool) {
	if registry == nil {
		return
	}
	usageCheckRequests.WithLabelValues(model, group, channel).Inc()
	if tampered {
		usageCheckTampered.WithLabelValues(model, group, channel).Inc()
	}
	if unreported {
		usageCheckUnreported.WithLabelValues(model, group, channel).Inc()
	}
}

// ObserveHTTP records one HTTP request sample. path should be the route template
// (gin FullPath) to keep label cardinality bounded.
func ObserveHTTP(method, path, status string, latencySeconds float64) {
	if registry == nil {
		return
	}
	httpRequests.WithLabelValues(method, path, status).Inc()
	httpDuration.WithLabelValues(method, path).Observe(latencySeconds)
}
