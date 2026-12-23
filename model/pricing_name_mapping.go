package model

import (
	"errors"
	"fmt"
	"strings"

	"github.com/QuantumNous/new-api/common"
)

// PricingNameRuleTypeReplacePrefix replaces a leading model-name fragment with
// another one, e.g. "claude-code-" -> "claude-" for "claude-code-opus-5".
const PricingNameRuleTypeReplacePrefix = "replace_prefix"

// PricingNameRule maps a concrete channel model name to the canonical name
// whose pricing should be consulted. The rule only affects price lookups; it
// never changes routing or runtime billing.
type PricingNameRule struct {
	Type string `json:"type"`
	From string `json:"from"`
	To   string `json:"to"`
}

// ValidatePricingNameMapping parses an optional model-name mapping rule. An
// empty value means the model has no pricing-name mapping.
func ValidatePricingNameMapping(raw string) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	rule, err := parsePricingNameRule(raw)
	if err != nil {
		return err
	}
	if strings.TrimSpace(rule.From) == "" {
		return errors.New("pricing name mapping prefix is required")
	}
	return nil
}

func parsePricingNameRule(raw string) (PricingNameRule, error) {
	var rule PricingNameRule
	if err := common.UnmarshalJsonStr(raw, &rule); err != nil {
		return rule, fmt.Errorf("invalid pricing name mapping: %w", err)
	}
	if rule.Type != PricingNameRuleTypeReplacePrefix {
		return rule, fmt.Errorf("unsupported pricing name mapping type: %s", rule.Type)
	}
	return rule, nil
}

// applyPricingNameRule applies one prefix replacement. Names that do not start
// with the configured prefix are returned unchanged, so a rule that does not
// match still allows pricing lookups under the original name.
func applyPricingNameRule(raw, name string) (string, error) {
	rule, err := parsePricingNameRule(raw)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(rule.From) == "" {
		return "", errors.New("pricing name mapping prefix is required")
	}
	if !strings.HasPrefix(name, rule.From) {
		return name, nil
	}
	resolved := strings.TrimSpace(rule.To + strings.TrimPrefix(name, rule.From))
	if resolved == "" {
		return name, nil
	}
	return resolved, nil
}

// ResolvePricingName returns the model name to use when looking up prices for
// a concrete channel model name. Metadata precedence follows the catalog:
// exact matches win, then prefix, suffix and contains. When no rule applies,
// the original name is returned so pricing lookups still work without a
// mapping.
func ResolvePricingName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("model name is required")
	}
	var records []Model
	if err := DB.Select("model_name", "name_rule", "pricing_name_mapping").
		Where("pricing_name_mapping <> ?", "").
		Order("id").
		Find(&records).Error; err != nil {
		return "", err
	}
	var matched *Model
	for i := range records {
		if records[i].NameRule == NameRuleExact && records[i].ModelName == name {
			matched = &records[i]
			break
		}
	}
	if matched == nil {
		for _, ruleType := range []int{NameRulePrefix, NameRuleSuffix, NameRuleContains} {
			for i := range records {
				if records[i].NameRule == ruleType && records[i].MatchesName(name) {
					matched = &records[i]
					break
				}
			}
			if matched != nil {
				break
			}
		}
	}
	if matched == nil {
		return name, nil
	}
	return applyPricingNameRule(matched.PricingNameMapping, name)
}
