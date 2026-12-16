package relay

import (
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/stretchr/testify/assert"
)

func TestRecentAdjustmentMask(t *testing.T) {
	const now = int64(1700000000)
	policy := model.CustomerClaudeCacheOptimization{}
	policy.NormalizeContentShape.Enabled = true
	policy.FixVolatileBreakpoint.Enabled = true
	policy.ForceExtendedTTL.Enabled = false
	changedAt := map[string]int64{
		common.AdjustmentTokenNormalizeContentShape: now - 60,
		common.AdjustmentTokenFixVolatileBreakpoint: now - 3601,
		// Disabled by the resolved policy: must never be armed.
		common.AdjustmentTokenForceExtendedTTL: now - 60,
		// Clock skew from another node: not recent.
		common.AdjustmentTokenStableBaseBreakpoint: now + 60,
	}

	mask := recentAdjustmentMask(changedAt, policy, 3600, now)
	assert.Equal(t, relaycommon.AdjustmentNormalizeContentShape, mask)

	// Exactly grace seconds old still counts; one second older does not.
	changedAt[common.AdjustmentTokenNormalizeContentShape] = now - 3600
	assert.Equal(t, relaycommon.AdjustmentNormalizeContentShape, recentAdjustmentMask(changedAt, policy, 3600, now))
	changedAt[common.AdjustmentTokenNormalizeContentShape] = now - 3601
	assert.Zero(t, recentAdjustmentMask(changedAt, policy, 3600, now))
}

func TestSuppressClaudeAdjustments(t *testing.T) {
	policy := model.CustomerClaudeCacheOptimization{}
	policy.NormalizeContentShape.Enabled = true
	policy.FallbackCacheBreakpoint.Enabled = true
	policy.FixVolatileBreakpoint.Enabled = true
	policy.StableBaseBreakpoint.Enabled = true
	policy.RetainPreviousBreakpoint.Enabled = true
	policy.ForceExtendedTTL.Enabled = true

	suppressed := suppressClaudeAdjustments(policy,
		relaycommon.AdjustmentNormalizeContentShape|relaycommon.AdjustmentForceExtendedTTL)

	assert.False(t, suppressed.NormalizeContentShape.Enabled)
	assert.False(t, suppressed.ForceExtendedTTL.Enabled)
	assert.True(t, suppressed.FallbackCacheBreakpoint.Enabled)
	assert.True(t, suppressed.FixVolatileBreakpoint.Enabled)
	assert.True(t, suppressed.StableBaseBreakpoint.Enabled)
	assert.True(t, suppressed.RetainPreviousBreakpoint.Enabled)
	// The input policy must stay untouched.
	assert.True(t, policy.NormalizeContentShape.Enabled)
	assert.True(t, policy.ForceExtendedTTL.Enabled)
}

func TestAdjustmentTokenFlags(t *testing.T) {
	all := relaycommon.AdjustmentNormalizeContentShape |
		relaycommon.AdjustmentFallbackCacheBreakpoint |
		relaycommon.AdjustmentFixVolatileBreakpoint |
		relaycommon.AdjustmentStableBaseBreakpoint |
		relaycommon.AdjustmentRetainPreviousBreakpoint |
		relaycommon.AdjustmentForceExtendedTTL
	tokens := all.Tokens()
	assert.Equal(t, []string{
		common.AdjustmentTokenNormalizeContentShape,
		common.AdjustmentTokenFallbackCacheBreakpoint,
		common.AdjustmentTokenFixVolatileBreakpoint,
		common.AdjustmentTokenStableBaseBreakpoint,
		common.AdjustmentTokenRetainPreviousBreakpoint,
		common.AdjustmentTokenForceExtendedTTL,
	}, tokens)
	assert.Equal(t, all, relaycommon.ParseAdjustmentFlags(tokens))
	assert.True(t, all.Has(relaycommon.AdjustmentNormalizeContentShape|relaycommon.AdjustmentForceExtendedTTL))
	assert.False(t, all.Has(relaycommon.AdjustmentFlag(1<<6)), "a flag outside the mask must not be contained")
}
