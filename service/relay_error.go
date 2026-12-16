package service

import (
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	prommetrics "github.com/QuantumNous/new-api/pkg/prom_metrics"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"github.com/bytedance/gopkg/util/gopool"
	"github.com/gin-gonic/gin"
)

// DecideRelayRetry is the single retry decision for relay attempts. The reason
// is recorded in the request policy decision events of the log details.
func DecideRelayRetry(c *gin.Context, err *types.NewAPIError, retryTimes int) PolicyDecision {
	if err == nil {
		return PolicyDecision{Action: "stop", Reason: "request_completed", Source: "system"}
	}
	if ShouldSkipRetryAfterChannelAffinityFailure(c) {
		source := RequestPolicy(c).SessionModeSource
		if source == "" {
			source = "session_rule"
		}
		return PolicyDecision{Action: "stop", Reason: "strict_session", Source: source}
	}
	if GetChannelConstraints(c).SuppressesRetry() {
		return PolicyDecision{Action: "stop", Reason: "pinned_channel", Source: "channel_constraint"}
	}
	if types.IsChannelError(err) {
		return PolicyDecision{Action: "retry", Reason: "channel_error", Source: "system"}
	}
	if types.IsSkipRetryError(err) {
		return PolicyDecision{Action: "stop", Reason: "non_retryable_error", Source: "system"}
	}
	if retryTimes <= 0 {
		return PolicyDecision{Action: "stop", Reason: "attempt_budget_exhausted", Source: "global"}
	}
	code := err.StatusCode
	if code >= 200 && code < 300 {
		return PolicyDecision{Action: "stop", Reason: "system_retry_exclusion", Source: "system"}
	}
	if code < 100 || code > 599 {
		return PolicyDecision{Action: "retry", Reason: "unrecognized_status", Source: "system"}
	}
	if operation_setting.IsAlwaysSkipRetryCode(err.GetErrorCode()) || operation_setting.IsAlwaysSkipRetryStatusCode(code) {
		return PolicyDecision{Action: "stop", Reason: "system_retry_exclusion", Source: "system"}
	}
	if operation_setting.ShouldRetryByStatusCode(code) {
		return PolicyDecision{Action: "retry", Reason: "retry_status_matched", Source: "global"}
	}
	return PolicyDecision{Action: "stop", Reason: "status_not_retryable", Source: "global"}
}

func ShouldRetryRelayError(c *gin.Context, openaiErr *types.NewAPIError, retryTimes int) bool {
	return DecideRelayRetry(c, openaiErr, retryTimes).Action == "retry"
}

func ProcessChannelError(c *gin.Context, channelError types.ChannelError, err *types.NewAPIError, relayInfo *relaycommon.RelayInfo, retryDetails ...map[string]any) {
	if err == nil {
		return
	}
	upstreamURLs := common.UpstreamAddresses(c)
	logger.LogError(c, common.LogText("channel error (channel #%d, status code: %d): %s", channelError.ChannelId, err.StatusCode, common.LocalLogPreview(err.MaskSensitiveErrorWithStatusCode(upstreamURLs...))))
	// A process-shutdown force-cancel is a gateway-side interruption, not an
	// upstream fault: never auto-ban the channel for it.
	shutdownInterrupted := c != nil && c.Request != nil && common.ProcessShutdownFromContext(c.Request.Context()) != nil
	if !shutdownInterrupted && ShouldDisableChannel(err) && channelError.AutoBan {
		reason := err.MaskSensitiveErrorWithStatusCode(upstreamURLs...)
		gopool.Go(func() {
			DisableChannel(channelError, reason)
		})
	}

	if constant.ErrorLogEnabled && types.IsRecordErrorLog(err) {
		userId := c.GetInt("id")
		tokenName := c.GetString("token_name")
		modelName := c.GetString("original_model")
		tokenId := c.GetInt("token_id")
		userGroup := c.GetString("group")
		other := model.NewLogOther()
		if c.Request != nil && c.Request.URL != nil {
			other.SetPublic("request_path", c.Request.URL.Path)
		}
		other.SetPublic("error_type", err.GetErrorType())
		other.SetPublic("error_code", err.GetErrorCode())
		other.SetPublic("status_code", err.StatusCode)
		// Record that this attempt's error matches the customer's status
		// override, so a real 5xx in the log alongside a customer-reported 4xx
		// stays explainable. The real status above is never rewritten; the
		// marker describes the error, which is only returned to the customer
		// if this attempt is the final one.
		if relayInfo != nil {
			if customerID, _ := common.CustomerFromContext(c); customerID != "" {
				if override := model.GetCustomerErrorStatusOverride(customerID); override.AppliesTo(err.StatusCode, relayInfo.OriginModelName) {
					other.SetAdmin("error_status_override_target", override.TargetStatusCode())
				}
			}
		}
		classification := ClassifyError(err.Error())
		other.SetAdmin("error_signature", classification.Signature)
		other.SetAdmin("error_signature_hash", classification.SignatureHash)
		other.SetAdmin("error_detailed_type", classification.DetailedErrorType)
		other.SetAdmin("error_attribution", classification.Attribution)
		other.SetAdmin("error_note", classification.Note)
		AppendRelayLogAdminInfo(c, relayInfo, other)
		AppendResponseModelLogInfo(relayInfo, other)
		AppendRequestKeyRenameInfo(relayInfo, other)
		AppendTaskPluginContextAuditInfo(c, other)
		// retry_triggered records whether this failed attempt fired an
		// error-triggered retry-override (detail present); the retry rewrite
		// detail is admin-only. Report-only; never affects billing.
		retryTriggered := len(retryDetails) > 0 && retryDetails[0] != nil
		other.SetAdmin("retry_triggered", retryTriggered)
		if retryTriggered {
			other.SetAdmin("retry_override", retryDetails[0])
		}
		startTime := common.GetContextKeyTime(c, constant.ContextKeyRequestStartTime)
		if startTime.IsZero() {
			startTime = time.Now()
		}
		useTimeSeconds := int(time.Since(startTime).Seconds())
		model.RecordErrorLog(c, userId, channelError.ChannelId, modelName, tokenName, err.MaskSensitiveErrorWithStatusCode(upstreamURLs...), tokenId, useTimeSeconds, common.GetContextKeyBool(c, constant.ContextKeyIsStream), userGroup, other)

		// Export one error metric sample labeled by the admin-configured short
		// name (bounded) plus request dimensions, for Prometheus/VM dashboards.
		if prommetrics.Enabled() {
			stream := "false"
			if common.GetContextKeyBool(c, constant.ContextKeyIsStream) {
				stream = "true"
			}
			protocol := ""
			if relayInfo != nil {
				protocol = string(relayInfo.RelayFormat)
			}
			// Prefer the resolved downstream customer id (trace tag or token
			// binding, also recorded on the log); fall back to the gateway
			// username when none is identified.
			customerLabel := c.GetString("username")
			if customerID, _ := common.CustomerFromContext(c); customerID != "" {
				customerLabel = customerID
			}
			prommetrics.RecordError(classification.DetailedErrorType, classification.Attribution,
				modelName, channelError.ChannelName, strconv.Itoa(err.StatusCode), protocol, stream, customerLabel)
		}
	}
}
