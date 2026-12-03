package operation_setting

import (
	"sync"
	"testing"

	"github.com/QuantumNous/new-api/setting/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func resetClientDisconnectSetting(t *testing.T) {
	t.Helper()
	original := clientDisconnectSetting
	t.Cleanup(func() {
		clientDisconnectSetting = original
		require.NoError(t, config.UpdateConfigFromMap(&clientDisconnectSetting, nil))
	})
	clientDisconnectSetting = ClientDisconnectSetting{Rules: []ClientDisconnectRule{}, CustomerIDs: []string{}}
	require.NoError(t, config.UpdateConfigFromMap(&clientDisconnectSetting, nil))
}

// TestAbortUpstreamOnClientDisconnect protects the global override and scoped
// model matching while keeping unconfigured requests on the default behavior.
func TestAbortUpstreamOnClientDisconnect(t *testing.T) {
	resetClientDisconnectSetting(t)
	require.False(t, AbortUpstreamOnClientDisconnect("team-a", "gpt-4o", "api-a"),
		"default (no rules or customers) must keep the upstream alive")
	assert.Equal(t, "[]", config.GlobalConfig.ExportAllConfigs()["client_disconnect_setting.customer_ids"])

	require.NoError(t, config.UpdateConfigFromMap(&clientDisconnectSetting, map[string]string{
		"rules": `[
			{"token_name":"team-a","model":"gpt-4o"},
			{"token_name":"team-b","model":"claude-3-5-sonnet"},
			{"token_name":"","model":"orphan-model"},
			{"token_name":"all-models","model":""},
			{"token_name":"wildcard","model":"*"},
			{"token_name":"prefix","model":"gpt-4*"},
			{"token_name":"spaces","model":"   "}
		]`,
	}))

	cases := []struct {
		name      string
		tokenName string
		model     string
		want      bool
	}{
		{"exact match", "team-a", "gpt-4o", true},
		{"second rule match", "team-b", "claude-3-5-sonnet", true},
		{"right token wrong model", "team-a", "gpt-4o-mini", false},
		{"wrong token right model", "team-c", "gpt-4o", false},
		{"empty token", "", "gpt-4o", false},
		{"empty model", "team-a", "", false},
		{"incomplete rule empty token", "", "orphan-model", false},
		{"omitted model matches any model", "all-models", "arbitrary-model", true},
		{"wildcard matches any model", "wildcard", "arbitrary-model", true},
		{"prefix matches base model", "prefix", "gpt-4", true},
		{"prefix matches extended model", "prefix", "gpt-4o-mini", true},
		{"prefix does not match another family", "prefix", "gpt-3.5-turbo", false},
		{"matching remains case sensitive", "prefix", "GPT-4o", false},
		{"omitted model still requires matching key", "other-key", "arbitrary-model", false},
		{"empty requested model does not match scoped rules", "all-models", "", false},
		{"whitespace model is omitted", "spaces", "arbitrary-model", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, AbortUpstreamOnClientDisconnect(tc.tokenName, tc.model, ""))
		})
	}

	t.Run("global switch overrides scopes and switching it off restores rules", func(t *testing.T) {
		require.NoError(t, config.GlobalConfig.LoadFromDB(map[string]string{
			"client_disconnect_setting.abort_all": "true",
		}))
		assert.Equal(t, "true", config.GlobalConfig.ExportAllConfigs()["client_disconnect_setting.abort_all"])
		assert.True(t, AbortUpstreamOnClientDisconnect("other-key", "other-model", ""))
		assert.True(t, AbortUpstreamOnClientDisconnect("", "", ""), "global mode does not require a scoped identity")
		require.NoError(t, config.UpdateConfigFromMap(GetClientDisconnectSetting(), map[string]string{"abort_all": "false"}))
		assert.False(t, AbortUpstreamOnClientDisconnect("other-key", "other-model", ""))
		assert.True(t, AbortUpstreamOnClientDisconnect("team-a", "gpt-4o", ""), "switching off global mode retains scoped rules")
	})
}

func TestClientDisconnectCustomerIDsConfiguration(t *testing.T) {
	resetClientDisconnectSetting(t)
	require.NoError(t, config.GlobalConfig.LoadFromDB(map[string]string{
		"client_disconnect_setting.customer_ids": `[" api-a ","","api-a","API-A","literal*"," "]`,
	}))
	assert.Equal(t, []string{"api-a", "API-A", "literal*"}, clientDisconnectSetting.CustomerIDs)
	assert.Equal(t, `["api-a","API-A","literal*"]`, config.GlobalConfig.ExportAllConfigs()["client_disconnect_setting.customer_ids"])
	assert.True(t, AbortUpstreamOnClientDisconnect("", "", "api-a"), "customer matches do not require key or model")
	assert.True(t, AbortUpstreamOnClientDisconnect("", "", "literal*"), "stars in customer IDs are literal")
	assert.False(t, AbortUpstreamOnClientDisconnect("", "", "literal-other"))
	assert.False(t, AbortUpstreamOnClientDisconnect("", "", ""))

	for _, value := range []string{"", "null", `{}`, `"api-a"`, `[1]`, `[true]`, `[null]`, `["api-a",{}]`, `["api-a"`, `["api-a"] trailing`} {
		t.Run("invalid "+value, func(t *testing.T) {
			assert.EqualError(t, ValidateClientDisconnectCustomerIDsJSON(value), "Client disconnect customer IDs must be a JSON array of strings")
			assert.Error(t, config.UpdateConfigFromMap(&clientDisconnectSetting, map[string]string{"customer_ids": value}))
			assert.True(t, AbortUpstreamOnClientDisconnect("", "", "api-a"), "invalid updates preserve the active policy")
		})
	}

	require.NoError(t, config.GlobalConfig.LoadFromDB(map[string]string{
		"client_disconnect_setting.customer_ids": `["api-b"]`,
	}))
	assert.False(t, AbortUpstreamOnClientDisconnect("", "", "api-a"), "reload removes stale IDs")
	assert.True(t, AbortUpstreamOnClientDisconnect("", "", "api-b"))
	require.NoError(t, config.UpdateConfigFromMap(&clientDisconnectSetting, map[string]string{"customer_ids": `[]`}))
	assert.False(t, AbortUpstreamOnClientDisconnect("", "", "api-b"))
	assert.Equal(t, "[]", config.GlobalConfig.ExportAllConfigs()["client_disconnect_setting.customer_ids"])
}

func TestClientDisconnectConcurrentConfigurationUpdates(t *testing.T) {
	resetClientDisconnectSetting(t)
	start := make(chan struct{})
	results := make(chan error, 2)
	var wg sync.WaitGroup
	for _, values := range []map[string]string{
		{"rules": `[{"token_name":"k","model":"m"}]`},
		{"customer_ids": `["api-a"]`},
	} {
		wg.Go(func() {
			<-start
			results <- config.UpdateConfigFromMap(&clientDisconnectSetting, values)
		})
	}
	close(start)
	// Matching can safely read the old or new policy while updates are in flight.
	assert.False(t, AbortUpstreamOnClientDisconnect("unknown", "unknown", "unknown"))
	wg.Wait()
	close(results)
	for err := range results {
		require.NoError(t, err)
	}
	assert.True(t, AbortUpstreamOnClientDisconnect("k", "m", ""))
	assert.True(t, AbortUpstreamOnClientDisconnect("", "", "api-a"), "concurrent independent updates must both survive")
}
