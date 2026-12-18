package model

import (
	"errors"
	"maps"
	"math"
	"net/http"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
)

// Customer maps a downstream customer id (the api_key_id decoded from the
// x-bce-aigw-trace-tag header) to a human-readable name plus per-model-series
// stat discounts and optional Claude cache optimization overrides. Discounts
// are reporting-only and never change actual billing.
type Customer struct {
	Id         int    `json:"id"`
	CustomerId string `json:"customer_id" gorm:"type:varchar(64);uniqueIndex"`
	Name       string `json:"name" gorm:"type:varchar(255);default:''"`
	Remark     string `json:"remark" gorm:"type:text"`
	// RejectRectification opts this customer out of every channel-level
	// request/response rectification: param/retry overrides, request key
	// renames, response filters and header overrides. A nil or false value
	// means rectification is accepted (the default).
	RejectRectification *bool `json:"reject_rectification,omitempty" gorm:"column:reject_rectification;type:bool;default:false"`
	// DefaultDiscount is the fallback multiplier applied when a model matches no
	// prefix. PrefixDiscounts maps a model-name prefix (a "series", e.g. claude /
	// gpt / gemini / grok) to its discount; a model takes the longest matching
	// prefix. PrefixDiscounts is the serialized JSON persisted to the DB and
	// PrefixDiscountMap its decoded form used by the API and cache.
	DefaultDiscount             float64                          `json:"default_discount"`
	PrefixDiscounts             string                           `json:"-" gorm:"type:text"`
	PrefixDiscountMap           map[string]float64               `json:"prefix_discounts" gorm:"-"`
	CreatedTime                 int64                            `json:"created_time" gorm:"bigint"`
	UpdatedTime                 int64                            `json:"updated_time" gorm:"bigint"`
	ClaudeCacheOptimizationJSON string                           `json:"-" gorm:"column:claude_cache_optimization_json;type:text"`
	ClaudeCacheOptimization     *CustomerClaudeCacheOptimization `json:"claude_cache_optimization" gorm:"-"`
	// ClaudeCacheOptimizationChangedAt records when each rule was last changed
	// while enabled (keyed by the adjustment tokens in common/constants.go).
	// It arms the adjustment guard: a 400 shortly after a change is retried
	// once without the newly changed rules.
	ClaudeCacheOptimizationChangedAtJSON string                        `json:"-" gorm:"column:claude_cache_optimization_changed_at_json;type:text"`
	ClaudeCacheOptimizationChangedAt     map[string]int64              `json:"-" gorm:"-"`
	SessionIdentityJSON                  string                        `json:"-" gorm:"column:session_identity_json;type:text"`
	SessionIdentity                      *common.SessionIdentityConfig `json:"session_identity" gorm:"-"`
	LogHeadersJSON                       string                        `json:"-" gorm:"column:log_headers_json;type:text"`
	// LogHeaders names downstream request headers whose values are recorded in
	// usage and error logs. A nil slice means "not configured" (legacy
	// clients omit the field); an empty non-nil slice clears the setting.
	LogHeaders                      []string `json:"log_headers,omitempty" gorm:"-"`
	UpstreamResponseHeaderRulesJSON string   `json:"-" gorm:"column:upstream_response_header_rules_json;type:text"`
	// UpstreamResponseHeaderRules names response headers to detect per
	// endpoint/channel/mode. A nil slice preserves the setting on update; an
	// explicit empty slice clears it.
	UpstreamResponseHeaderRules     []UpstreamResponseHeaderRule `json:"upstream_response_header_rules,omitempty" gorm:"-"`
	SessionRoutingModelPrefixesJSON string                       `json:"-" gorm:"column:session_routing_model_prefixes_json;type:text"`
	SessionRoutingModelPrefixes     map[string]bool              `json:"session_routing_model_prefixes" gorm:"-"`
	ErrorStatusOverrideJSON         string                       `json:"-" gorm:"column:error_status_override_json;type:text"`
	ErrorStatusOverride             *CustomerErrorStatusOverride `json:"error_status_override" gorm:"-"`
}

// CustomerErrorStatusOverride masks the HTTP status code a customer sees for
// relay errors. It only rewrites the client-facing response: the real status
// still drives retries, channel auto-ban, logs and metrics.
type CustomerErrorStatusOverride struct {
	Enabled bool `json:"enabled"`
	// StatusCode is the status returned to the client; 0 defaults to 400.
	StatusCode int `json:"status_code"`
	// Preserve lists status codes that must be returned unchanged.
	Preserve []int `json:"preserve,omitempty"`
	// ModelPrefixes scopes the override to matching models. Empty means all.
	ModelPrefixes []string `json:"model_prefixes,omitempty"`
}

// TargetStatusCode returns the configured target, defaulting to 400. Only
// 4xx/5xx targets are accepted so the override can never mask an error as a
// success.
func (o *CustomerErrorStatusOverride) TargetStatusCode() int {
	if o == nil || o.StatusCode < http.StatusBadRequest || o.StatusCode > 599 {
		return http.StatusBadRequest
	}
	return o.StatusCode
}

// MatchesModel reports whether the prefix list covers the model. Empty matches
// everything; prefixes are literal and case-insensitive, and the alias
// normalized model name is also considered.
func (o *CustomerErrorStatusOverride) MatchesModel(model string) bool {
	if o == nil {
		return false
	}
	if len(o.ModelPrefixes) == 0 {
		return true
	}
	candidates := []string{model}
	if normalized := ratio_setting.RoutingMatchModelName(model); normalized != "" && normalized != model {
		candidates = append(candidates, normalized)
	}
	for _, prefix := range o.ModelPrefixes {
		prefix = strings.TrimSpace(prefix)
		if prefix == "" {
			continue
		}
		for _, candidate := range candidates {
			if strings.HasPrefix(strings.ToLower(candidate), strings.ToLower(prefix)) {
				return true
			}
		}
	}
	return false
}

// AppliesTo reports whether the given status should be rewritten for the
// model. Only 4xx/5xx are eligible and preserved codes always win.
func (o *CustomerErrorStatusOverride) AppliesTo(status int, model string) bool {
	if o == nil || !o.Enabled {
		return false
	}
	if status < http.StatusBadRequest || status > 599 || slices.Contains(o.Preserve, status) {
		return false
	}
	return o.MatchesModel(model)
}

// clone returns a normalized private copy; invalid codes and prefixes are
// dropped.
func (o *CustomerErrorStatusOverride) clone() *CustomerErrorStatusOverride {
	if o == nil {
		return nil
	}
	result := *o
	result.Preserve = normalizePreservedStatusCodes(o.Preserve)
	result.ModelPrefixes = normalizedModelPrefixes(o.ModelPrefixes)
	return &result
}

// normalizePreservedStatusCodes dedupes and sorts valid 4xx/5xx codes.
func normalizePreservedStatusCodes(codes []int) []int {
	if len(codes) == 0 {
		return nil
	}
	result := make([]int, 0, len(codes))
	for _, code := range codes {
		if code >= http.StatusBadRequest && code <= 599 && !slices.Contains(result, code) {
			result = append(result, code)
		}
	}
	slices.Sort(result)
	if len(result) == 0 {
		return nil
	}
	return result
}

// CustomerClaudeCacheOptimization overrides all six global rules when non-nil.
// A nil configuration inherits legacy global behavior; disabled rules never do.
type CustomerClaudeCacheOptimization struct {
	ForceExtendedTTL         CustomerClaudeCacheOptimizationRule `json:"force_extended_ttl"`
	FixVolatileBreakpoint    CustomerClaudeCacheOptimizationRule `json:"fix_volatile_breakpoint"`
	RetainPreviousBreakpoint CustomerClaudeCacheOptimizationRule `json:"retain_previous_breakpoint"`
	StableBaseBreakpoint     CustomerClaudeCacheOptimizationRule `json:"stable_base_breakpoint"`
	FallbackCacheBreakpoint  CustomerClaudeCacheOptimizationRule `json:"fallback_cache_breakpoint"`
	NormalizeContentShape    CustomerClaudeCacheOptimizationRule `json:"normalize_content_shape"`
}

type CustomerClaudeCacheOptimizationRule struct {
	Enabled       bool     `json:"enabled"`
	ModelPrefixes []string `json:"model_prefixes"`
}

// Matches applies only within Claude relay paths. Empty prefixes mean every
// model on those paths, including aliases; prefixes are literal, case-insensitive.
func (r CustomerClaudeCacheOptimizationRule) Matches(model string) bool {
	if !r.Enabled {
		return false
	}
	if len(r.ModelPrefixes) == 0 {
		return true
	}
	for _, prefix := range r.ModelPrefixes {
		prefix = strings.TrimSpace(prefix)
		if prefix != "" && strings.HasPrefix(strings.ToLower(model), strings.ToLower(prefix)) {
			return true
		}
	}
	return false
}

// clone normalizes prefixes without sharing writable slices with the source.
func (o *CustomerClaudeCacheOptimization) clone() *CustomerClaudeCacheOptimization {
	if o == nil {
		return nil
	}
	result := *o
	for _, rule := range []*CustomerClaudeCacheOptimizationRule{
		&result.ForceExtendedTTL, &result.FixVolatileBreakpoint,
		&result.RetainPreviousBreakpoint, &result.StableBaseBreakpoint,
		&result.FallbackCacheBreakpoint,
	} {
		prefixes := make([]string, 0, len(rule.ModelPrefixes))
		seen := make(map[string]bool, len(rule.ModelPrefixes))
		for _, prefix := range rule.ModelPrefixes {
			prefix = strings.TrimSpace(prefix)
			key := strings.ToLower(prefix)
			if prefix != "" && !seen[key] {
				prefixes = append(prefixes, prefix)
				seen[key] = true
			}
		}
		rule.ModelPrefixes = prefixes
	}
	return &result
}

// normalizeDiscount coerces any non-positive, NaN or Inf discount to 1 (no
// discount / discounted-amount equals the original amount).
func normalizeDiscount(d float64) float64 {
	if d <= 0 || math.IsNaN(d) || math.IsInf(d, 0) {
		return 1
	}
	return d
}

// hydrate decodes the independent configuration columns. Invalid discount
// entries are dropped; corrupt cache optimization overrides disable all rules.
func (c *Customer) hydrate() {
	c.ErrorStatusOverride = decodeCustomerErrorStatusOverride(c.ErrorStatusOverrideJSON)
	c.ClaudeCacheOptimization = decodeClaudeCacheOptimization(c.ClaudeCacheOptimizationJSON)
	c.ClaudeCacheOptimizationChangedAt = decodeClaudeCacheOptimizationChangedAt(c.ClaudeCacheOptimizationChangedAtJSON)
	c.SessionIdentity = nil
	if strings.TrimSpace(c.SessionIdentityJSON) != "" {
		var config *common.SessionIdentityConfig
		if err := common.UnmarshalJsonStr(c.SessionIdentityJSON, &config); err != nil {
			common.SysError("failed to parse customer session identity: " + err.Error())
			// Corrupt explicit configuration must not silently run extraction.
			config = &common.SessionIdentityConfig{}
		}
		c.SessionIdentity = config.Clone()
	}
	c.LogHeaders = nil
	if strings.TrimSpace(c.LogHeadersJSON) != "" {
		var headers []string
		if err := common.UnmarshalJsonStr(c.LogHeadersJSON, &headers); err != nil {
			common.SysError("failed to parse customer log headers: " + err.Error())
		} else {
			c.LogHeaders = normalizeLogRequestHeaderNames(headers)
		}
	}
	c.UpstreamResponseHeaderRules = nil
	if strings.TrimSpace(c.UpstreamResponseHeaderRulesJSON) != "" {
		var rules []UpstreamResponseHeaderRule
		if err := common.UnmarshalJsonStr(c.UpstreamResponseHeaderRulesJSON, &rules); err != nil {
			common.SysError("failed to parse customer upstream response header rules: " + err.Error())
		} else {
			_, normalized, err := serializeUpstreamResponseHeaderRules(rules)
			if err != nil {
				common.SysError("failed to normalize customer upstream response header rules: " + err.Error())
			} else {
				c.UpstreamResponseHeaderRules = normalized
			}
		}
	}
	c.SessionRoutingModelPrefixes = map[string]bool{}
	if strings.TrimSpace(c.SessionRoutingModelPrefixesJSON) != "" {
		var raw map[string]bool
		if err := common.UnmarshalJsonStr(c.SessionRoutingModelPrefixesJSON, &raw); err != nil {
			common.SysError("failed to parse customer session routing model prefixes: " + err.Error())
		} else {
			for prefix, enabled := range raw {
				prefix = strings.TrimSpace(prefix)
				if prefix != "" {
					c.SessionRoutingModelPrefixes[prefix] = enabled
				}
			}
		}
	}
	c.PrefixDiscountMap = map[string]float64{}
	if strings.TrimSpace(c.PrefixDiscounts) == "" {
		return
	}
	raw := map[string]float64{}
	if err := common.UnmarshalJsonStr(c.PrefixDiscounts, &raw); err != nil {
		common.SysError("failed to parse customer prefix discounts: " + err.Error())
		return
	}
	for prefix, d := range raw {
		if prefix == "" || d <= 0 || math.IsNaN(d) || math.IsInf(d, 0) {
			continue
		}
		c.PrefixDiscountMap[prefix] = d
	}
}

// serialize normalizes the API-facing map and writes it back to the stored
// string column, keeping only valid positive entries.
func (c *Customer) serialize() error {
	c.ErrorStatusOverrideJSON = ""
	if c.ErrorStatusOverride != nil {
		c.ErrorStatusOverride = c.ErrorStatusOverride.clone()
		b, err := common.Marshal(c.ErrorStatusOverride)
		if err != nil {
			return err
		}
		c.ErrorStatusOverrideJSON = string(b)
	}
	c.ClaudeCacheOptimizationJSON = ""
	if c.ClaudeCacheOptimization != nil {
		c.ClaudeCacheOptimization = c.ClaudeCacheOptimization.clone()
		b, err := common.Marshal(c.ClaudeCacheOptimization)
		if err != nil {
			return err
		}
		c.ClaudeCacheOptimizationJSON = string(b)
	}
	c.SessionIdentityJSON = ""
	if c.SessionIdentity != nil {
		c.SessionIdentity = c.SessionIdentity.Clone()
		b, err := common.Marshal(c.SessionIdentity)
		if err != nil {
			return err
		}
		c.SessionIdentityJSON = string(b)
	}
	c.LogHeadersJSON = ""
	if c.LogHeaders != nil {
		headers := normalizeLogRequestHeaderNames(c.LogHeaders)
		if err := validateLogRequestHeaderNames(headers); err != nil {
			return err
		}
		c.LogHeaders = headers
		if headers == nil {
			c.LogHeadersJSON = "[]"
		} else {
			b, err := common.Marshal(headers)
			if err != nil {
				return err
			}
			c.LogHeadersJSON = string(b)
		}
	}
	if c.UpstreamResponseHeaderRules != nil || c.UpstreamResponseHeaderRulesJSON == "" {
		data, rules, err := serializeUpstreamResponseHeaderRules(c.UpstreamResponseHeaderRules)
		if err != nil {
			return err
		}
		c.UpstreamResponseHeaderRules = rules
		c.UpstreamResponseHeaderRulesJSON = data
	}
	clean := map[string]float64{}
	for prefix, d := range c.PrefixDiscountMap {
		prefix = strings.TrimSpace(prefix)
		if prefix == "" || d <= 0 || math.IsNaN(d) || math.IsInf(d, 0) {
			continue
		}
		clean[prefix] = d
	}
	c.PrefixDiscountMap = clean
	if len(clean) == 0 {
		c.PrefixDiscounts = ""
	} else {
		b, err := common.Marshal(clean)
		if err != nil {
			return err
		}
		c.PrefixDiscounts = string(b)
	}
	if c.SessionRoutingModelPrefixes != nil {
		sessionRoutingPrefixes := map[string]bool{}
		for prefix, enabled := range c.SessionRoutingModelPrefixes {
			prefix = strings.TrimSpace(prefix)
			if prefix != "" {
				sessionRoutingPrefixes[prefix] = enabled
			}
		}
		c.SessionRoutingModelPrefixes = sessionRoutingPrefixes
		if len(sessionRoutingPrefixes) == 0 {
			c.SessionRoutingModelPrefixesJSON = ""
		} else {
			b, err := common.Marshal(sessionRoutingPrefixes)
			if err != nil {
				return err
			}
			c.SessionRoutingModelPrefixesJSON = string(b)
		}
	}
	return nil
}

func GetAllCustomers(startIdx int, num int) (customers []*Customer, total int64, err error) {
	if err = DB.Model(&Customer{}).Count(&total).Error; err != nil {
		return nil, 0, err
	}
	if err = DB.Order("id desc").Limit(num).Offset(startIdx).Find(&customers).Error; err != nil {
		return nil, 0, err
	}
	for _, c := range customers {
		c.hydrate()
	}
	return customers, total, nil
}

func SearchCustomers(keyword string, startIdx int, num int) (customers []*Customer, total int64, err error) {
	like := "%" + keyword + "%"
	query := DB.Model(&Customer{}).Where("customer_id LIKE ? OR name LIKE ? OR remark LIKE ?", like, like, like)
	if err = query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	if err = query.Order("id desc").Limit(num).Offset(startIdx).Find(&customers).Error; err != nil {
		return nil, 0, err
	}
	for _, c := range customers {
		c.hydrate()
	}
	return customers, total, nil
}

func GetCustomerById(id int) (*Customer, error) {
	if id == 0 {
		return nil, errors.New("id 为空！")
	}
	customer := Customer{Id: id}
	if err := DB.First(&customer, "id = ?", id).Error; err != nil {
		return nil, err
	}
	customer.hydrate()
	return &customer, nil
}

// decodeClaudeCacheOptimization parses the persisted override. Corrupt
// explicit configuration disables all rules rather than falling back to global
// enablement.
func decodeClaudeCacheOptimization(raw string) *CustomerClaudeCacheOptimization {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var config *CustomerClaudeCacheOptimization
	if err := common.UnmarshalJsonStr(raw, &config); err != nil {
		common.SysError("failed to parse customer Claude cache optimization: " + err.Error())
		return &CustomerClaudeCacheOptimization{}
	}
	return config.clone()
}

// decodeCustomerErrorStatusOverride parses the persisted override. Corrupt
// configuration disables the override rather than silently rewriting statuses.
func decodeCustomerErrorStatusOverride(raw string) *CustomerErrorStatusOverride {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var config *CustomerErrorStatusOverride
	if err := common.UnmarshalJsonStr(raw, &config); err != nil {
		common.SysError("failed to parse customer error status override: " + err.Error())
		return nil
	}
	return config.clone()
}

func decodeClaudeCacheOptimizationChangedAt(raw string) map[string]int64 {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var changedAt map[string]int64
	if err := common.UnmarshalJsonStr(raw, &changedAt); err != nil {
		common.SysError("failed to parse customer Claude cache optimization change times: " + err.Error())
		return nil
	}
	return changedAt
}

// claudeCacheOptimizationRuleEntry associates a config rule with its stable
// adjustment token.
type claudeCacheOptimizationRuleEntry struct {
	token string
	rule  *CustomerClaudeCacheOptimizationRule
}

// claudeCacheOptimizationRuleEntries lists all six rules in a stable order.
func claudeCacheOptimizationRuleEntries(config *CustomerClaudeCacheOptimization) []claudeCacheOptimizationRuleEntry {
	if config == nil {
		return nil
	}
	return []claudeCacheOptimizationRuleEntry{
		{common.AdjustmentTokenForceExtendedTTL, &config.ForceExtendedTTL},
		{common.AdjustmentTokenFixVolatileBreakpoint, &config.FixVolatileBreakpoint},
		{common.AdjustmentTokenRetainPreviousBreakpoint, &config.RetainPreviousBreakpoint},
		{common.AdjustmentTokenStableBaseBreakpoint, &config.StableBaseBreakpoint},
		{common.AdjustmentTokenFallbackCacheBreakpoint, &config.FallbackCacheBreakpoint},
		{common.AdjustmentTokenNormalizeContentShape, &config.NormalizeContentShape},
	}
}

// sameClaudeCacheOptimizationRule reports whether two rules have the same
// effective configuration. Prefix matching is case-insensitive and order is
// irrelevant, so compare a normalized set.
func sameClaudeCacheOptimizationRule(a, b CustomerClaudeCacheOptimizationRule) bool {
	if a.Enabled != b.Enabled {
		return false
	}
	return slices.Equal(normalizedModelPrefixes(a.ModelPrefixes), normalizedModelPrefixes(b.ModelPrefixes))
}

func normalizedModelPrefixes(prefixes []string) []string {
	normalized := make([]string, 0, len(prefixes))
	seen := make(map[string]bool, len(prefixes))
	for _, prefix := range prefixes {
		prefix = strings.ToLower(strings.TrimSpace(prefix))
		if prefix != "" && !seen[prefix] {
			normalized = append(normalized, prefix)
			seen[prefix] = true
		}
	}
	slices.Sort(normalized)
	return normalized
}

// refreshClaudeCacheOptimizationChangedAt updates the per-rule change
// timestamps against the previously persisted configuration. A rule gets a
// fresh timestamp when it switches on or changes while enabled, and loses it
// when switched off. A nil new config (legacy update payload omitting the
// field) preserves the persisted timestamps untouched.
func (c *Customer) refreshClaudeCacheOptimizationChangedAt(previous *CustomerClaudeCacheOptimization, previousChangedAt map[string]int64) {
	changedAt := make(map[string]int64, len(previousChangedAt))
	maps.Copy(changedAt, previousChangedAt)
	if c.ClaudeCacheOptimization == nil {
		c.ClaudeCacheOptimizationChangedAt = changedAt
		return
	}
	for _, entry := range claudeCacheOptimizationRuleEntries(c.ClaudeCacheOptimization) {
		if !entry.rule.Enabled {
			delete(changedAt, entry.token)
			continue
		}
		var previousRule *CustomerClaudeCacheOptimizationRule
		for _, previousEntry := range claudeCacheOptimizationRuleEntries(previous) {
			if previousEntry.token == entry.token {
				previousRule = previousEntry.rule
				break
			}
		}
		if previousRule == nil || !previousRule.Enabled || !sameClaudeCacheOptimizationRule(*previousRule, *entry.rule) {
			changedAt[entry.token] = c.UpdatedTime
		}
	}
	c.ClaudeCacheOptimizationChangedAt = changedAt
}

// serializeChangedAt writes the per-rule change timestamps to their column.
// A nil or empty map is stored as an empty string.
func (c *Customer) serializeChangedAt() error {
	if len(c.ClaudeCacheOptimizationChangedAt) == 0 {
		c.ClaudeCacheOptimizationChangedAtJSON = ""
		return nil
	}
	b, err := common.Marshal(c.ClaudeCacheOptimizationChangedAt)
	if err != nil {
		return err
	}
	c.ClaudeCacheOptimizationChangedAtJSON = string(b)
	return nil
}

// normalize trims the customer id and coerces the default discount into range;
// it is shared by Insert and Update so validation stays identical.
func (c *Customer) normalize() error {
	c.CustomerId = strings.TrimSpace(c.CustomerId)
	if c.CustomerId == "" {
		return errors.New("客户 ID 不能为空")
	}
	c.Name = strings.TrimSpace(c.Name)
	c.DefaultDiscount = normalizeDiscount(c.DefaultDiscount)
	return c.serialize()
}

func (c *Customer) Insert() error {
	if err := c.normalize(); err != nil {
		return err
	}
	now := common.GetTimestamp()
	c.CreatedTime = now
	c.UpdatedTime = now
	c.refreshClaudeCacheOptimizationChangedAt(nil, nil)
	if err := c.serializeChangedAt(); err != nil {
		return err
	}
	if err := DB.Create(c).Error; err != nil {
		return err
	}
	_ = refreshCustomerCache()
	return nil
}

func (c *Customer) Update() error {
	if err := c.normalize(); err != nil {
		return err
	}
	c.UpdatedTime = common.GetTimestamp()
	// Load the previously persisted cache-optimization config so per-rule
	// change timestamps can be refreshed before this update overwrites it.
	var persisted struct {
		ClaudeCacheOptimizationJSON          string
		ClaudeCacheOptimizationChangedAtJSON string
	}
	if err := DB.Model(&Customer{}).
		Select("claude_cache_optimization_json", "claude_cache_optimization_changed_at_json").
		Where("id = ?", c.Id).
		Scan(&persisted).Error; err != nil {
		return err
	}
	c.refreshClaudeCacheOptimizationChangedAt(
		decodeClaudeCacheOptimization(persisted.ClaudeCacheOptimizationJSON),
		decodeClaudeCacheOptimizationChangedAt(persisted.ClaudeCacheOptimizationChangedAtJSON),
	)
	if err := c.serializeChangedAt(); err != nil {
		return err
	}
	// Select the columns explicitly so clearing Name/Remark/discounts persists
	// (GORM's Updates skips zero values otherwise).
	columns := []string{"customer_id", "name", "remark", "default_discount", "prefix_discounts", "updated_time", "claude_cache_optimization_changed_at_json"}
	// A nil opt-out is preserved so legacy clients that omit the field cannot
	// silently re-enable rectification for a customer that opted out.
	if c.RejectRectification != nil {
		columns = append(columns, "reject_rectification")
	}
	// Legacy clients omit this field. Only an explicit object replaces the
	// persisted override; an empty object explicitly disables every rule.
	if c.ClaudeCacheOptimization != nil {
		columns = append(columns, "claude_cache_optimization_json")
	}
	if c.SessionIdentity != nil {
		columns = append(columns, "session_identity_json")
	}
	if c.LogHeaders != nil {
		columns = append(columns, "log_headers_json")
	}
	if c.UpstreamResponseHeaderRules != nil {
		columns = append(columns, "upstream_response_header_rules_json")
	}
	if c.SessionRoutingModelPrefixes != nil {
		columns = append(columns, "session_routing_model_prefixes_json")
	}
	// Legacy clients omit this field. Only an explicit object replaces the
	// persisted override; an empty object explicitly disables it.
	if c.ErrorStatusOverride != nil {
		columns = append(columns, "error_status_override_json")
	}
	err := DB.Model(c).Where("id = ?", c.Id).
		Select(columns).
		Updates(c).Error
	if err != nil {
		return err
	}
	_ = refreshCustomerCache()
	return nil
}

func DeleteCustomerById(id int) error {
	if id == 0 {
		return errors.New("id 为空！")
	}
	if err := DB.Delete(&Customer{}, "id = ?", id).Error; err != nil {
		return err
	}
	_ = refreshCustomerCache()
	return nil
}
