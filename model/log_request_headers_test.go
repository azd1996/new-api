package model

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func TestLogRequestHeaderValues(t *testing.T) {
	headers := http.Header{}
	headers.Set("x-claude-code-session-id", " abc ")
	headers.Set("X-SESSION-ID", "xyz")

	assert.Equal(t, map[string]string{
		"x-claude-code-session-id": "abc",
		"x-session-id":             "xyz",
	}, logRequestHeaderValues([]string{
		"X-Claude-Code-Session-Id",
		"x-session-id",
		"  Helicone-Session-Id  ",
		"missing-header",
		"",
	}, headers))
	assert.Nil(t, logRequestHeaderValues(nil, headers))
	assert.Nil(t, logRequestHeaderValues([]string{"x-session-id"}, nil))
}

func TestNormalizeAndValidateLogRequestHeaderNames(t *testing.T) {
	assert.Equal(t, []string{"x-session-id", "agent-session-id"},
		normalizeLogRequestHeaderNames([]string{"  X-Session-Id ", "x-session-id", "Agent-Session-Id", ""}))
	assert.Nil(t, normalizeLogRequestHeaderNames([]string{" ", ""}))
	assert.NoError(t, validateLogRequestHeaderNames([]string{"x-session-id", "x-session-id"}))
	assert.Error(t, validateLogRequestHeaderNames([]string{"bad name"}))
	assert.Error(t, validateLogRequestHeaderNames([]string{"bad/name"}))
}

func TestCustomerLogHeadersSerialization(t *testing.T) {
	customer := &Customer{CustomerId: "log-headers-customer", LogHeaders: []string{
		"  X-Claude-Code-Session-Id ",
		"x-session-id",
		"x-session-id",
	}}
	require.NoError(t, customer.serialize())
	assert.Equal(t, `["x-claude-code-session-id","x-session-id"]`, customer.LogHeadersJSON)
	customer.hydrate()
	assert.Equal(t, []string{"x-claude-code-session-id", "x-session-id"}, customer.LogHeaders)

	invalid := &Customer{CustomerId: "invalid", LogHeaders: []string{"bad name"}}
	assert.Error(t, invalid.serialize())

	empty := &Customer{CustomerId: "empty", LogHeaders: []string{}}
	require.NoError(t, empty.serialize())
	assert.Equal(t, "[]", empty.LogHeadersJSON)
}

func TestCustomerUpstreamResponseHeaderRulesSerialization(t *testing.T) {
	customer := &Customer{CustomerId: "response-headers-customer", UpstreamResponseHeaderRules: []UpstreamResponseHeaderRule{{
		Endpoint: "responses", ChannelType: constant.ChannelTypeAzure, Mode: "both",
		Headers: []string{" APIM-Request-ID ", "apim-request-id", "x-ms-request-id"},
	}}}
	require.NoError(t, customer.serialize())
	assert.Contains(t, customer.UpstreamResponseHeaderRulesJSON, `"headers":["apim-request-id","x-ms-request-id"]`)
	customer.hydrate()
	assert.Equal(t, []string{"apim-request-id", "x-ms-request-id"}, customer.UpstreamResponseHeaderRules[0].Headers)

	invalid := &Customer{UpstreamResponseHeaderRules: []UpstreamResponseHeaderRule{{
		Endpoint: "responses", ChannelType: constant.ChannelTypeAzure, Mode: "stream", Headers: []string{"authorization"},
	}}}
	assert.Error(t, invalid.serialize())

	empty := &Customer{UpstreamResponseHeaderRules: []UpstreamResponseHeaderRule{}}
	require.NoError(t, empty.serialize())
	assert.Equal(t, "[]", empty.UpstreamResponseHeaderRulesJSON)

	loaded := &Customer{
		CustomerId:                      "response-headers-legacy-update",
		UpstreamResponseHeaderRulesJSON: `[{"endpoint":"messages","channel_type":1,"mode":"stream","headers":["x-old"]}]`,
	}
	require.NoError(t, loaded.serialize())
	assert.Equal(t, `[{"endpoint":"messages","channel_type":1,"mode":"stream","headers":["x-old"]}]`, loaded.UpstreamResponseHeaderRulesJSON)

	loaded.UpstreamResponseHeaderRules = []UpstreamResponseHeaderRule{}
	require.NoError(t, loaded.serialize())
	assert.Equal(t, "[]", loaded.UpstreamResponseHeaderRulesJSON)
}

func newRequestHeaderLogDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { assert.NoError(t, sqlDB.Close()) })
	require.NoError(t, db.AutoMigrate(&Log{}, &Customer{}))
	return db
}

func TestRecordLogsWriteConfiguredCustomerRequestHeaders(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := newRequestHeaderLogDB(t)

	oldDB, oldLogDB := DB, LOG_DB
	oldMainType, oldLogType := common.MainDatabaseType(), common.LogDatabaseType()
	oldConsumeEnabled := common.LogConsumeEnabled
	t.Cleanup(func() {
		DB, LOG_DB = oldDB, oldLogDB
		common.SetDatabaseTypes(oldMainType, oldLogType)
		common.LogConsumeEnabled = oldConsumeEnabled
	})
	DB, LOG_DB = db, db
	common.SetDatabaseTypes(common.DatabaseTypeSQLite, common.DatabaseTypeSQLite)
	common.LogConsumeEnabled = true

	customer := &Customer{
		CustomerId: "log-headers-customer",
		LogHeaders: []string{
			"X-Claude-Code-Session-Id",
			"x-session-id",
			"missing-header",
		},
	}
	require.NoError(t, customer.Insert())
	// Insert serializes/normalizes the configuration before it is cached.
	assert.Equal(t, []string{
		"x-claude-code-session-id", "x-session-id", "missing-header",
	}, GetCustomerLogHeaders(customer.CustomerId))

	newRequest := func() *http.Request {
		req := httptest.NewRequest(http.MethodPost, "/v1/messages", nil)
		req.Header.Set("X-Claude-Code-Session-Id", "sess-1")
		req.Header.Set("x-session-id", "sess-2")
		return req
	}

	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = newRequest()
	common.SetContextKey(c, constant.ContextKeyTokenCustomerID, customer.CustomerId)
	RecordErrorLog(c, 0, 0, "", "", "boom", 0, 0, false, "", NewLogOther())

	consumeC, _ := gin.CreateTestContext(httptest.NewRecorder())
	consumeC.Request = newRequest()
	common.SetContextKey(consumeC, constant.ContextKeyTokenCustomerID, customer.CustomerId)
	RecordConsumeLog(consumeC, 0, RecordConsumeLogParams{
		ChannelId: 1, ModelName: "claude-3", TokenName: "t", Quota: 1, Other: NewLogOther(),
	})

	var logs []Log
	require.NoError(t, db.Find(&logs).Error)
	require.Len(t, logs, 2)
	for _, log := range logs {
		var stored map[string]any
		require.NoError(t, common.UnmarshalJsonStr(log.Other, &stored))
		admin, ok := stored["admin_info"].(map[string]any)
		require.True(t, ok)
		headers, ok := admin["request_headers"].(map[string]any)
		require.True(t, ok, "request_headers must be recorded on the admin tier")
		assert.Equal(t, "sess-1", headers["x-claude-code-session-id"])
		assert.Equal(t, "sess-2", headers["x-session-id"])
		assert.NotContains(t, headers, "missing-header")
	}
}
