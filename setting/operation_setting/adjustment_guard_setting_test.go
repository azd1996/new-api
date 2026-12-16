package operation_setting

import (
	"testing"

	"github.com/QuantumNous/new-api/setting/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestAdjustmentGuardSettingUpdate(t *testing.T) {
	original := adjustmentGuardSetting
	t.Cleanup(func() {
		adjustmentGuardSetting = original
		require.NoError(t, config.UpdateConfigFromMap(&adjustmentGuardSetting, nil))
	})
	adjustmentGuardSetting = AdjustmentGuardSetting{Enabled: true, GraceSeconds: 24 * 60 * 60}
	require.NoError(t, config.UpdateConfigFromMap(&adjustmentGuardSetting, nil))

	require.NoError(t, config.UpdateConfigFromMap(&adjustmentGuardSetting, map[string]string{
		"enabled":       "false",
		"grace_seconds": "3600",
	}))
	assert.False(t, GetAdjustmentGuardSetting().Enabled)
	assert.Equal(t, 3600, GetAdjustmentGuardSetting().GraceSeconds)

	assert.Error(t, config.UpdateConfigFromMap(&adjustmentGuardSetting, map[string]string{
		"grace_seconds": "-1",
	}), "negative grace periods must be rejected")
	assert.Error(t, config.UpdateConfigFromMap(&adjustmentGuardSetting, map[string]string{
		"enabled": "not-a-bool",
	}), "invalid booleans must be rejected")
}
