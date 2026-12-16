package operation_setting

import (
	"strconv"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/config"
)

const (
	AdjustmentGuardEnabledOptionKey      = "adjustment_guard_setting.enabled"
	AdjustmentGuardGraceSecondsOptionKey = "adjustment_guard_setting.grace_seconds"
)

// AdjustmentGuardSetting controls the one-shot retry for upstream 400s that
// happen while a customer's recently changed Claude cache-optimization rules
// are in effect. The retry replays the request without the newly changed rules.
type AdjustmentGuardSetting struct {
	Enabled      bool `json:"enabled"`
	GraceSeconds int  `json:"grace_seconds"`
}

var adjustmentGuardSetting = AdjustmentGuardSetting{
	Enabled:      true,
	GraceSeconds: 24 * 60 * 60,
}

func init() {
	config.GlobalConfig.Register("adjustment_guard_setting", &adjustmentGuardSetting)
}

func GetAdjustmentGuardSetting() *AdjustmentGuardSetting {
	return &adjustmentGuardSetting
}

// UpdateFromMap validates and publishes the setting in one step.
func (s *AdjustmentGuardSetting) UpdateFromMap(values map[string]string) error {
	type plainSetting AdjustmentGuardSetting
	next := plainSetting(*s)
	if value, exists := values["enabled"]; exists {
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return common.NewMessage("Adjustment guard enabled must be a boolean")
		}
		next.Enabled = enabled
	}
	if value, exists := values["grace_seconds"]; exists {
		seconds, err := strconv.Atoi(value)
		if err != nil || seconds < 0 {
			return common.NewMessage("Adjustment guard grace period must be a non-negative integer")
		}
		next.GraceSeconds = seconds
	}
	*s = AdjustmentGuardSetting(next)
	return nil
}
