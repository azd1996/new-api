package operation_setting

import (
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/config"
)

const ClientDisconnectAbortAllOptionKey = "client_disconnect_setting.abort_all"

// ClientDisconnectRule scopes abort-on-disconnect to an exact api-key name and
// a client-requested model. An omitted model or "*" matches all models; a trailing
// "*" matches a model prefix. An empty token name never matches.
type ClientDisconnectRule struct {
	TokenName string `json:"token_name"`
	Model     string `json:"model"`
}

// ClientDisconnectSetting opts requests into aborting the upstream stream on
// client disconnect. The global switch, exact customer IDs, and scoped rules are
// independent opt-ins. With none matching, the upstream continues to final usage.
type ClientDisconnectSetting struct {
	AbortAll    bool                   `json:"abort_all"`
	Rules       []ClientDisconnectRule `json:"rules"`
	CustomerIDs []string               `json:"customer_ids"`
}

var clientDisconnectSetting = ClientDisconnectSetting{
	Rules:       []ClientDisconnectRule{},
	CustomerIDs: []string{},
}

type clientDisconnectPolicy struct {
	abortAll    bool
	rules       []ClientDisconnectRule
	customerIDs map[string]struct{}
}

var clientDisconnectPolicySnapshot atomic.Pointer[clientDisconnectPolicy]
var clientDisconnectUpdateMutex sync.Mutex

func init() {
	_ = clientDisconnectSetting.UpdateFromMap(nil)
	config.GlobalConfig.Register("client_disconnect_setting", &clientDisconnectSetting)
}

func GetClientDisconnectSetting() *ClientDisconnectSetting {
	return &clientDisconnectSetting
}

func parseClientDisconnectCustomerIDs(value string) ([]string, error) {
	var rawIDs []*string
	if !strings.HasPrefix(strings.TrimSpace(value), "[") || common.UnmarshalJsonStr(value, &rawIDs) != nil {
		return nil, common.NewMessage("Client disconnect customer IDs must be a JSON array of strings")
	}
	ids := make([]string, 0, len(rawIDs))
	seen := make(map[string]struct{}, len(rawIDs))
	for _, rawID := range rawIDs {
		if rawID == nil {
			return nil, common.NewMessage("Client disconnect customer IDs must be a JSON array of strings")
		}
		id := strings.TrimSpace(*rawID)
		if id == "" {
			continue
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	return ids, nil
}

// NormalizeClientDisconnectAbortAll validates the switch and keeps its persisted
// value identical to the boolean strings understood by the settings UI.
func NormalizeClientDisconnectAbortAll(value string) (string, error) {
	enabled, err := strconv.ParseBool(value)
	if err != nil {
		return "", common.NewMessage("Client disconnect global switch must be a boolean")
	}
	return strconv.FormatBool(enabled), nil
}

// ValidateClientDisconnectCustomerIDsJSON rejects invalid values before the
// option persistence path writes anything. IDs are exact, not glob patterns.
func ValidateClientDisconnectCustomerIDsJSON(value string) error {
	_, err := parseClientDisconnectCustomerIDs(value)
	return err
}

// UpdateFromMap is the config manager's opt-in update hook. Build the next policy
// before publishing it so stream requests never read mutable configuration.
func (s *ClientDisconnectSetting) UpdateFromMap(values map[string]string) error {
	clientDisconnectUpdateMutex.Lock()
	defer clientDisconnectUpdateMutex.Unlock()

	// The alias keeps the generic decoder from re-entering this hook.
	type plainSetting ClientDisconnectSetting
	next := plainSetting(*s)
	if value, exists := values["abort_all"]; exists {
		normalized, err := NormalizeClientDisconnectAbortAll(value)
		if err != nil {
			return err
		}
		next.AbortAll = normalized == "true"
	}
	if value, exists := values["customer_ids"]; exists {
		ids, err := parseClientDisconnectCustomerIDs(value)
		if err != nil {
			return err
		}
		next.CustomerIDs = ids
	}
	// These fields have already been validated and normalized above.
	otherValues := make(map[string]string, len(values))
	for key, value := range values {
		if key != "abort_all" && key != "customer_ids" {
			otherValues[key] = value
		}
	}
	if err := config.UpdateConfigFromMap(&next, otherValues); err != nil {
		return err
	}
	policy := &clientDisconnectPolicy{
		abortAll:    next.AbortAll,
		rules:       slices.Clone(next.Rules),
		customerIDs: make(map[string]struct{}, len(next.CustomerIDs)),
	}
	for _, id := range next.CustomerIDs {
		if id != "" {
			policy.customerIDs[id] = struct{}{}
		}
	}
	*s = ClientDisconnectSetting(next)
	clientDisconnectPolicySnapshot.Store(policy)
	return nil
}

// AbortUpstreamOnClientDisconnect matches one policy snapshot per stream. The
// customer ID must come from the existing trusted request identity resolver.
func AbortUpstreamOnClientDisconnect(tokenName, model, customerID string) bool {
	policy := clientDisconnectPolicySnapshot.Load()
	if policy.abortAll {
		return true
	}
	if customerID != "" {
		if _, matched := policy.customerIDs[customerID]; matched {
			return true
		}
	}
	if tokenName == "" || model == "" {
		return false
	}
	for _, rule := range policy.rules {
		if rule.TokenName == "" || rule.TokenName != tokenName {
			continue
		}
		pattern := strings.TrimSpace(rule.Model)
		if pattern == "" || matchModelPattern(pattern, model) {
			return true
		}
	}
	return false
}
