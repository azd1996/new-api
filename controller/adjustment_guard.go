package controller

import (
	"net/http"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/prom_metrics"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"github.com/gin-gonic/gin"
)

const (
	adjustmentGuardOutcomeSuccess = "retry_success"
	adjustmentGuardOutcomeFailed  = "retry_failed"
	adjustmentGuardOutcomeSkipped = "skipped_response_started"
)

// maybeApplyAdjustmentGuard handles the one-shot adjustment guard: when an
// upstream 400 arrives while a recently changed customer adjustment actually
// rewrote the request, retry the same channel once with those rules disabled.
// The retry replays the client's original request body (the relay loop rebuilds
// it every attempt), so only the newly changed rules are removed. Returns true
// when the guard scheduled that retry.
func maybeApplyAdjustmentGuard(c *gin.Context, info *relaycommon.RelayInfo, channel *model.Channel,
	apiErr *types.NewAPIError, retryParam *service.RetryParam) bool {
	if info == nil || channel == nil || apiErr == nil || info.AdjustmentGuardDone {
		return false
	}
	setting := operation_setting.GetAdjustmentGuardSetting()
	if setting == nil || !setting.Enabled {
		return false
	}
	// Only upstream-returned 400s are candidates. Gateway-generated validation
	// errors also carry 400 but never reached the provider, so retrying them
	// would be pointless. Channel status-code mappings rewrite StatusCode
	// before this hook, so prefer the preserved original status.
	status := apiErr.StatusCode
	if apiErr.OriginalStatusCode != 0 {
		status = apiErr.OriginalStatusCode
	}
	if status != http.StatusBadRequest || apiErr.GetErrorCode() != types.ErrorCodeBadResponseStatusCode {
		return false
	}
	triggered := info.AdjustFlags & info.RecentAdjustments
	if triggered == 0 {
		return false
	}
	customer := adjustmentGuardCustomer(c)
	tokens := triggered.Tokens()
	for _, token := range tokens {
		prommetrics.RecordAdjustmentGuard400(customer, channel.Name, token)
	}
	// If any bytes already reached the client (e.g. an SSE keep-alive ping),
	// the retry cannot cleanly replace the response.
	if c.Writer.Written() {
		for _, token := range tokens {
			prommetrics.RecordAdjustmentGuardRetry(customer, channel.Name, token, adjustmentGuardOutcomeSkipped)
		}
		return false
	}
	info.AdjustmentGuardDone = true
	info.AdjustmentGuardActive = true
	info.AdjustmentGuardTriggered = triggered
	info.SuppressAdjustments |= triggered
	logger.LogInfo(c, common.LogText("adjustment guard: upstream 400 with recently changed adjustments %v, retrying once without them", tokens))
	// Same-channel one-shot retry, exactly like a retry-override: pin the
	// channel and grant a retry that does not consume the retry budget.
	service.SetPinnedChannel(c, channel.Id)
	retryParam.ResetRetryNextTry()
	return true
}

// recordAdjustmentGuardOutcome records the result of the attempt that ran with
// the newly changed rules suppressed. Called at most once per request.
func recordAdjustmentGuardOutcome(c *gin.Context, info *relaycommon.RelayInfo, channel *model.Channel, success bool) {
	if info == nil || !info.AdjustmentGuardActive || info.AdjustmentGuardTriggered == 0 {
		return
	}
	info.AdjustmentGuardActive = false
	outcome := adjustmentGuardOutcomeFailed
	if success {
		outcome = adjustmentGuardOutcomeSuccess
	}
	info.AdjustmentGuardOutcome = outcome
	customer := adjustmentGuardCustomer(c)
	for _, token := range info.AdjustmentGuardTriggered.Tokens() {
		prommetrics.RecordAdjustmentGuardRetry(customer, channel.Name, token, outcome)
	}
}

func adjustmentGuardCustomer(c *gin.Context) string {
	if customerID, _ := common.CustomerFromContext(c); customerID != "" {
		return customerID
	}
	return c.GetString("username")
}
