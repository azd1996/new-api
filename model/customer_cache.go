package model

import (
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
)

// Customer config is admin-managed and tiny, so it is kept fully in memory and
// rebuilt on every mutation. The map is keyed by CustomerId. Lookups run on the
// log-write hot path (name resolution + per-model stat discount), so they must
// not hit the DB per request.
var (
	customerCacheMu   sync.RWMutex
	customerCacheOnce sync.Once
	customerCache     map[string]*Customer
)

func ensureCustomerCache() {
	customerCacheOnce.Do(func() { _ = refreshCustomerCache() })
}

// refreshCustomerCache rebuilds the in-memory customer map from the DB. Called
// at first use and after every create/update/delete.
func refreshCustomerCache() error {
	var customers []*Customer
	if err := DB.Find(&customers).Error; err != nil {
		return err
	}
	m := make(map[string]*Customer, len(customers))
	for _, c := range customers {
		c.hydrate()
		m[c.CustomerId] = c
	}
	customerCacheMu.Lock()
	customerCache = m
	customerCacheMu.Unlock()
	return nil
}

// SyncCustomerCache periodically rebuilds the customer cache from the DB so
// customer config created/edited on another instance propagates to this one
// without a restart, mirroring SyncChannelCache / SyncOptions. frequency is the
// SYNC_FREQUENCY interval in seconds; a non-positive value disables polling.
func SyncCustomerCache(frequency int) {
	if frequency <= 0 {
		return
	}
	for {
		time.Sleep(time.Duration(frequency) * time.Second)
		if err := refreshCustomerCache(); err != nil {
			common.SysError("failed to sync customer cache: " + err.Error())
		}
	}
}

func getCachedCustomer(customerID string) (*Customer, bool) {
	if customerID == "" {
		return nil, false
	}
	ensureCustomerCache()
	customerCacheMu.RLock()
	defer customerCacheMu.RUnlock()
	c, ok := customerCache[customerID]
	return c, ok
}

// CustomerName returns the configured display name for a customer id, or "" when
// the customer has no mapping configured.
func CustomerName(customerID string) string {
	if c, ok := getCachedCustomer(customerID); ok {
		return c.Name
	}
	return ""
}

// GetCustomerClaudeCacheOptimization returns a private copy of the customer's
// override, or nil when legacy global behavior should be inherited.
func GetCustomerClaudeCacheOptimization(customerID string) *CustomerClaudeCacheOptimization {
	if c, ok := getCachedCustomer(customerID); ok {
		return c.ClaudeCacheOptimization.clone()
	}
	return nil
}

// GetCustomerClaudeCacheOptimizationChangedAt returns a private copy of the
// per-rule change timestamps for a customer's explicit Claude cache
// optimization config, or nil when there are none.
func GetCustomerClaudeCacheOptimizationChangedAt(customerID string) map[string]int64 {
	if c, ok := getCachedCustomer(customerID); ok && c.ClaudeCacheOptimizationChangedAt != nil {
		return maps.Clone(c.ClaudeCacheOptimizationChangedAt)
	}
	return nil
}

// GetCustomerSessionIdentity returns a private copy of the customer's session
// identity extraction configuration, or nil when it has none.
func GetCustomerSessionIdentity(customerID string) *common.SessionIdentityConfig {
	if c, ok := getCachedCustomer(customerID); ok {
		return c.SessionIdentity.Clone()
	}
	return nil
}

// GetCustomerLogHeaders returns a copy of the customer's configured request
// header names, or nil when the customer has none.
func GetCustomerLogHeaders(customerID string) []string {
	if c, ok := getCachedCustomer(customerID); ok && c.LogHeaders != nil {
		return slices.Clone(c.LogHeaders)
	}
	return nil
}

// GetCustomerUpstreamResponseHeaderRules returns a deep-enough copy for the
// mutable nested header slices.
func GetCustomerUpstreamResponseHeaderRules(customerID string) []UpstreamResponseHeaderRule {
	customer, ok := getCachedCustomer(customerID)
	if !ok {
		return nil
	}
	rules := make([]UpstreamResponseHeaderRule, len(customer.UpstreamResponseHeaderRules))
	for i, rule := range customer.UpstreamResponseHeaderRules {
		rules[i] = rule
		rules[i].Headers = slices.Clone(rule.Headers)
	}
	return rules
}

func CustomerUpstreamResponseHeaderNames(customerID, endpoint string, channelType int, stream bool) []string {
	rules := GetCustomerUpstreamResponseHeaderRules(customerID)
	var names []string
	for _, rule := range rules {
		if rule.Endpoint != endpoint || rule.ChannelType != channelType {
			continue
		}
		if rule.Mode != "both" && (rule.Mode == "stream") != stream {
			continue
		}
		for _, name := range rule.Headers {
			if !slices.Contains(names, name) {
				names = append(names, name)
			}
		}
	}
	return names
}

// CustomerRejectsRectification reports whether the customer has opted out of
// channel-level request/response rectification. Unknown customers accept it.
func CustomerRejectsRectification(customerID string) bool {
	c, ok := getCachedCustomer(customerID)
	return ok && c.RejectRectification != nil && *c.RejectRectification
}

// GetCustomerErrorStatusOverride returns a private copy of the customer's
// response error status override, or nil when the customer has none.
func GetCustomerErrorStatusOverride(customerID string) *CustomerErrorStatusOverride {
	if c, ok := getCachedCustomer(customerID); ok {
		return c.ErrorStatusOverride.clone()
	}
	return nil
}

// CustomerConfigured reports whether a customer id has an admin-managed mapping
// (name + discounts). The customer-statistics dashboard uses this to decide
// whether the per-customer discounted amount is meaningful or should fall back
// to the channel-discounted amount.
func CustomerConfigured(customerID string) bool {
	_, ok := getCachedCustomer(customerID)
	return ok
}

// CustomerSessionRoutingEnabledForModel resolves customer × model-prefix
// routing. An unmatched model is disabled by default.
func CustomerSessionRoutingEnabledForModel(customerID, modelName string) bool {
	c, ok := getCachedCustomer(customerID)
	if !ok {
		return false
	}
	modelNames := []string{modelName}
	if normalized := ratio_setting.RoutingMatchModelName(modelName); normalized != "" &&
		normalized != modelName {
		modelNames = append(modelNames, normalized)
	}
	bestPrefix := ""
	enabled := false
	for prefix, value := range c.SessionRoutingModelPrefixes {
		prefix = strings.TrimSpace(prefix)
		if prefix == "" || len(prefix) <= len(bestPrefix) {
			continue
		}
		for _, candidate := range modelNames {
			if strings.HasPrefix(strings.ToLower(candidate), strings.ToLower(prefix)) {
				bestPrefix = prefix
				enabled = value
				break
			}
		}
	}
	return enabled
}

// CustomerModelDiscount returns the reporting-only stat discount multiplier for
// (customerID, modelName): the longest matching model-name prefix ("series")
// wins. When no series matches, it returns 1; the legacy customer default
// discount is intentionally ignored. Matching is case-insensitive. The result
// is always positive/finite.
func CustomerModelDiscount(customerID, modelName string) float64 {
	return ResolveCustomerModelDiscount(customerID, modelName).Discount
}

// CustomerDiscountResolution records whether a configured series matched,
// independently of its multiplier (a configured discount of 1 is still a match).
type CustomerDiscountResolution struct {
	Discount      float64
	Fallback      bool
	MatchedPrefix string
}

// ResolveCustomerModelDiscount resolves the reporting discount and its provenance.
// Missing customers and unmatched series fall back to 1, ignoring legacy defaults.
func ResolveCustomerModelDiscount(customerID, modelName string) CustomerDiscountResolution {
	c, ok := getCachedCustomer(customerID)
	if !ok {
		return CustomerDiscountResolution{Discount: 1, Fallback: true}
	}
	lowerModel := strings.ToLower(modelName)
	best := ""
	for prefix := range c.PrefixDiscountMap {
		if len(prefix) > len(best) && strings.HasPrefix(lowerModel, strings.ToLower(prefix)) {
			best = prefix
		}
	}
	if best != "" {
		return CustomerDiscountResolution{
			Discount:      normalizeDiscount(c.PrefixDiscountMap[best]),
			MatchedPrefix: best,
		}
	}
	return CustomerDiscountResolution{Discount: 1, Fallback: true}
}
