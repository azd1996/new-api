package model

import (
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func allClaudeCacheRulesEnabled() *CustomerClaudeCacheOptimization {
	return &CustomerClaudeCacheOptimization{
		ForceExtendedTTL:         CustomerClaudeCacheOptimizationRule{Enabled: true},
		FixVolatileBreakpoint:    CustomerClaudeCacheOptimizationRule{Enabled: true},
		RetainPreviousBreakpoint: CustomerClaudeCacheOptimizationRule{Enabled: true},
		StableBaseBreakpoint:     CustomerClaudeCacheOptimizationRule{Enabled: true},
		FallbackCacheBreakpoint:  CustomerClaudeCacheOptimizationRule{Enabled: true},
		NormalizeContentShape:    CustomerClaudeCacheOptimizationRule{Enabled: true},
	}
}

func TestRefreshClaudeCacheOptimizationChangedAt(t *testing.T) {
	const now = int64(1700000000)

	t.Run("new config timestamps every enabled rule", func(t *testing.T) {
		config := allClaudeCacheRulesEnabled()
		config.FixVolatileBreakpoint.Enabled = false
		customer := &Customer{UpdatedTime: now, ClaudeCacheOptimization: config}

		customer.refreshClaudeCacheOptimizationChangedAt(nil, nil)

		require.Len(t, customer.ClaudeCacheOptimizationChangedAt, 5)
		assert.Equal(t, now, customer.ClaudeCacheOptimizationChangedAt[common.AdjustmentTokenNormalizeContentShape])
		assert.Equal(t, now, customer.ClaudeCacheOptimizationChangedAt[common.AdjustmentTokenForceExtendedTTL])
		assert.NotContains(t, customer.ClaudeCacheOptimizationChangedAt, common.AdjustmentTokenFixVolatileBreakpoint)
	})

	t.Run("unchanged enabled rules keep their previous timestamp", func(t *testing.T) {
		previous := allClaudeCacheRulesEnabled()
		previous.NormalizeContentShape.ModelPrefixes = []string{"claude"}
		previousChanged := map[string]int64{
			common.AdjustmentTokenNormalizeContentShape: now - 100,
			common.AdjustmentTokenFixVolatileBreakpoint: now - 200,
		}
		customer := &Customer{UpdatedTime: now, ClaudeCacheOptimization: previous}

		customer.refreshClaudeCacheOptimizationChangedAt(previous, previousChanged)

		assert.Equal(t, now-100, customer.ClaudeCacheOptimizationChangedAt[common.AdjustmentTokenNormalizeContentShape])
		assert.Equal(t, now-200, customer.ClaudeCacheOptimizationChangedAt[common.AdjustmentTokenFixVolatileBreakpoint])
	})

	t.Run("changing a rule's prefixes refreshes only that rule", func(t *testing.T) {
		previous := allClaudeCacheRulesEnabled()
		previous.NormalizeContentShape.ModelPrefixes = []string{"claude"}
		previous.RetainPreviousBreakpoint.ModelPrefixes = []string{"gpt", "claude"}
		previousChanged := map[string]int64{
			common.AdjustmentTokenNormalizeContentShape:    now - 100,
			common.AdjustmentTokenRetainPreviousBreakpoint: now - 100,
		}
		next := allClaudeCacheRulesEnabled()
		next.NormalizeContentShape.ModelPrefixes = []string{"claude", "gpt"}
		next.RetainPreviousBreakpoint.ModelPrefixes = []string{"gpt", "Claude"}
		customer := &Customer{UpdatedTime: now, ClaudeCacheOptimization: next}

		customer.refreshClaudeCacheOptimizationChangedAt(previous, previousChanged)

		assert.Equal(t, now, customer.ClaudeCacheOptimizationChangedAt[common.AdjustmentTokenNormalizeContentShape],
			"changed prefixes must refresh the timestamp")
		assert.Equal(t, now-100, customer.ClaudeCacheOptimizationChangedAt[common.AdjustmentTokenRetainPreviousBreakpoint],
			"the same prefix set in a different order or case must not refresh")
	})

	t.Run("disabling a rule removes its timestamp", func(t *testing.T) {
		previous := allClaudeCacheRulesEnabled()
		previousChanged := map[string]int64{
			common.AdjustmentTokenStableBaseBreakpoint: now - 50,
		}
		next := allClaudeCacheRulesEnabled()
		next.StableBaseBreakpoint.Enabled = false
		customer := &Customer{UpdatedTime: now, ClaudeCacheOptimization: next}

		customer.refreshClaudeCacheOptimizationChangedAt(previous, previousChanged)

		assert.NotContains(t, customer.ClaudeCacheOptimizationChangedAt, common.AdjustmentTokenStableBaseBreakpoint)
	})

	t.Run("legacy update without config preserves previous timestamps", func(t *testing.T) {
		previousChanged := map[string]int64{
			common.AdjustmentTokenForceExtendedTTL: now - 10,
		}
		customer := &Customer{UpdatedTime: now}

		customer.refreshClaudeCacheOptimizationChangedAt(nil, previousChanged)

		assert.Equal(t, previousChanged, customer.ClaudeCacheOptimizationChangedAt)
	})
}

func TestClaudeCacheOptimizationChangedAtSerialization(t *testing.T) {
	changedAt := map[string]int64{
		common.AdjustmentTokenNormalizeContentShape: 1700000000,
		common.AdjustmentTokenForceExtendedTTL:      1700000001,
	}
	customer := &Customer{ClaudeCacheOptimizationChangedAt: changedAt}
	require.NoError(t, customer.serializeChangedAt())

	assert.Contains(t, customer.ClaudeCacheOptimizationChangedAtJSON, common.AdjustmentTokenNormalizeContentShape)
	assert.Equal(t, changedAt, decodeClaudeCacheOptimizationChangedAt(customer.ClaudeCacheOptimizationChangedAtJSON))
	assert.Nil(t, decodeClaudeCacheOptimizationChangedAt(""))
}
