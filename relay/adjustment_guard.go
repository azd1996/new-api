package relay

import (
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"
)

// recentClaudeAdjustmentMask returns the rules that are enabled for this
// request by the resolved policy and whose customer configuration changed
// within the adjustment-guard grace window. It is recomputed for every attempt
// so a config edit between attempts is picked up.
func recentClaudeAdjustmentMask(customerID string, policy model.CustomerClaudeCacheOptimization) relaycommon.AdjustmentFlag {
	setting := operation_setting.GetAdjustmentGuardSetting()
	if customerID == "" || setting == nil || !setting.Enabled || setting.GraceSeconds <= 0 {
		return 0
	}
	changedAt := model.GetCustomerClaudeCacheOptimizationChangedAt(customerID)
	if len(changedAt) == 0 {
		return 0
	}
	return recentAdjustmentMask(changedAt, policy, setting.GraceSeconds, time.Now().Unix())
}

// recentAdjustmentMask selects the enabled rules whose timestamp falls within
// the grace window. A future timestamp (clock skew between nodes) is not
// considered recent, so a skewed node cannot keep a rule armed forever.
func recentAdjustmentMask(changedAt map[string]int64, policy model.CustomerClaudeCacheOptimization, graceSeconds int, now int64) relaycommon.AdjustmentFlag {
	var mask relaycommon.AdjustmentFlag
	for _, entry := range []struct {
		flag    relaycommon.AdjustmentFlag
		token   string
		enabled bool
	}{
		{relaycommon.AdjustmentNormalizeContentShape, common.AdjustmentTokenNormalizeContentShape, policy.NormalizeContentShape.Enabled},
		{relaycommon.AdjustmentFallbackCacheBreakpoint, common.AdjustmentTokenFallbackCacheBreakpoint, policy.FallbackCacheBreakpoint.Enabled},
		{relaycommon.AdjustmentFixVolatileBreakpoint, common.AdjustmentTokenFixVolatileBreakpoint, policy.FixVolatileBreakpoint.Enabled},
		{relaycommon.AdjustmentStableBaseBreakpoint, common.AdjustmentTokenStableBaseBreakpoint, policy.StableBaseBreakpoint.Enabled},
		{relaycommon.AdjustmentRetainPreviousBreakpoint, common.AdjustmentTokenRetainPreviousBreakpoint, policy.RetainPreviousBreakpoint.Enabled},
		{relaycommon.AdjustmentForceExtendedTTL, common.AdjustmentTokenForceExtendedTTL, policy.ForceExtendedTTL.Enabled},
	} {
		if !entry.enabled {
			continue
		}
		changed, ok := changedAt[entry.token]
		if !ok {
			continue
		}
		if elapsed := now - changed; elapsed >= 0 && elapsed <= int64(graceSeconds) {
			mask |= entry.flag
		}
	}
	return mask
}

// suppressClaudeAdjustments returns a copy of the policy with the rules
// selected by the mask disabled, so the guard's retry runs without them.
func suppressClaudeAdjustments(policy model.CustomerClaudeCacheOptimization, suppressed relaycommon.AdjustmentFlag) model.CustomerClaudeCacheOptimization {
	if suppressed&relaycommon.AdjustmentNormalizeContentShape != 0 {
		policy.NormalizeContentShape.Enabled = false
	}
	if suppressed&relaycommon.AdjustmentFallbackCacheBreakpoint != 0 {
		policy.FallbackCacheBreakpoint.Enabled = false
	}
	if suppressed&relaycommon.AdjustmentFixVolatileBreakpoint != 0 {
		policy.FixVolatileBreakpoint.Enabled = false
	}
	if suppressed&relaycommon.AdjustmentStableBaseBreakpoint != 0 {
		policy.StableBaseBreakpoint.Enabled = false
	}
	if suppressed&relaycommon.AdjustmentRetainPreviousBreakpoint != 0 {
		policy.RetainPreviousBreakpoint.Enabled = false
	}
	if suppressed&relaycommon.AdjustmentForceExtendedTTL != 0 {
		policy.ForceExtendedTTL.Enabled = false
	}
	return policy
}
