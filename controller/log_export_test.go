package controller

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/go-redis/redis/v8"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// callLogHandler runs a log handler as the given user and returns the JSON
// lines of the response.
func callLogHandler(t *testing.T, handler gin.HandlerFunc, userId int, role int, query string) []map[string]any {
	t.Helper()
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/log?"+query, nil)
	ctx.Set("id", userId)
	ctx.Set("role", role)
	handler(ctx)
	var lines []map[string]any
	for line := range strings.SplitSeq(strings.TrimSpace(recorder.Body.String()), "\n") {
		var value map[string]any
		require.NoError(t, common.UnmarshalJsonStr(line, &value))
		lines = append(lines, value)
	}
	return lines
}

func exportedRequestIds(lines []map[string]any) []any {
	ids := make([]any, 0, len(lines))
	for _, line := range lines[:len(lines)-1] {
		ids = append(ids, line["request_id"])
	}
	return ids
}

// seedExportLogs stores logs of two users: three in the last hour and one
// from 400 days ago.
func seedExportLogs(t *testing.T, mainDB *gorm.DB, logDB *gorm.DB, now int64) {
	t.Helper()
	require.NoError(t, mainDB.Create(&model.Channel{Id: 9, Name: "primary"}).Error)
	logs := []model.Log{
		{UserId: 1, Username: "alice", CreatedAt: now - 3600, Type: model.LogTypeConsume, ModelName: "gpt-a", ChannelId: 9, Quota: 10, RequestId: "a-1", Other: `{"admin_info":{"use_channel":["9"]}}`},
		{UserId: 2, Username: "bob", CreatedAt: now - 1800, Type: model.LogTypeConsume, ModelName: "gpt-b", ChannelId: 9, Quota: 20, RequestId: "b-1"},
		{UserId: 1, Username: "alice", CreatedAt: now - 60, Type: model.LogTypeError, ModelName: "gpt-a", RequestId: "a-2"},
		{UserId: 1, Username: "alice", CreatedAt: now - 400*24*3600, Type: model.LogTypeConsume, ModelName: "gpt-a", RequestId: "a-old"},
	}
	for i := range logs {
		require.NoError(t, logDB.Create(&logs[i]).Error)
	}
}

func useLogExportDatabases(t *testing.T, mainDB *gorm.DB, logDB *gorm.DB, mainType common.DatabaseType, logType common.DatabaseType) {
	t.Helper()
	previousDB, previousLogDB := model.DB, model.LOG_DB
	previousMain, previousLog := common.MainDatabaseType(), common.LogDatabaseType()
	previousRedis, previousMemory := common.RedisEnabled, common.MemoryCacheEnabled
	model.DB, model.LOG_DB = mainDB, logDB
	common.SetDatabaseTypes(mainType, logType)
	common.RedisEnabled, common.MemoryCacheEnabled = false, false
	t.Cleanup(func() {
		model.DB, model.LOG_DB = previousDB, previousLogDB
		common.SetDatabaseTypes(previousMain, previousLog)
		common.RedisEnabled, common.MemoryCacheEnabled = previousRedis, previousMemory
	})
}

func TestLogExportDatabaseMatrix(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previousMaster := common.IsMasterNode
	common.IsMasterNode = true
	t.Cleanup(func() { common.IsMasterNode = previousMaster })
	for _, tc := range []struct {
		kind, env string
		typ       common.DatabaseType
	}{
		{"sqlite", "", common.DatabaseTypeSQLite},
		{"mysql", "AUDIT_MYSQL_DSN", common.DatabaseTypeMySQL},
		{"postgres", "AUDIT_POSTGRES_DSN", common.DatabaseTypePostgreSQL},
		{"clickhouse", "AUDIT_CLICKHOUSE_DSN", common.DatabaseTypeClickHouse},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			dsn := os.Getenv(tc.env)
			if tc.env != "" && dsn == "" {
				t.Skip(tc.env + " is not configured")
			}
			db, isolatedDSN := newAuditTestDatabase(t, tc.kind, dsn)
			mainDB, mainType := db, tc.typ
			if tc.kind == "clickhouse" {
				mainDB, _ = newAuditTestDatabase(t, "sqlite", "")
				mainType = common.DatabaseTypeSQLite
			}
			useLogExportDatabases(t, mainDB, db, mainType, tc.typ)
			require.NoError(t, mainDB.AutoMigrate(&model.Channel{}))
			if tc.kind == "clickhouse" {
				t.Setenv("LOG_SQL_DSN", isolatedDSN)
				require.NoError(t, model.InitLogDB())
			} else {
				require.NoError(t, db.AutoMigrate(&model.Log{}))
			}
			versionSQL := "SELECT version()"
			if tc.kind == "sqlite" {
				versionSQL = "SELECT sqlite_version()"
			}
			var version string
			require.NoError(t, model.LOG_DB.Raw(versionSQL).Scan(&version).Error)
			t.Logf("log database: %s %s", tc.kind, version)
			now := time.Now().Unix()
			seedExportLogs(t, mainDB, model.LOG_DB, now)
			query := fmt.Sprintf("start_timestamp=%d&end_timestamp=%d", now-2*24*3600, now+3600)

			listed := callLogHandler(t, GetUserLogs, 1, common.RoleCommonUser, query)[0]
			require.Equal(t, true, listed["success"])
			assert.EqualValues(t, 2, listed["data"].(map[string]any)["total"])
			listed = callLogHandler(t, GetAllLogs, 3, common.RoleAdminUser, query+"&username=alice")[0]
			require.Equal(t, true, listed["success"])
			assert.EqualValues(t, 2, listed["data"].(map[string]any)["total"])

			own := callLogHandler(t, ExportUserLogs, 1, common.RoleCommonUser, query)
			require.Len(t, own, 3)
			assert.Equal(t, []any{"a-2", "a-1"}, exportedRequestIds(own))
			assert.Equal(t, map[string]any{"success": true, "message": "", "data": map[string]any{"count": float64(2)}}, own[2])
			assert.Equal(t, float64(1), own[0]["id"], "user exports carry list positions, not row ids")
			assert.Empty(t, own[1]["channel_name"])
			assert.NotContains(t, own[1]["other"], "admin_info")

			all := callLogHandler(t, ExportAllLogs, 3, common.RoleAdminUser, query+"&model_name=gpt-%25")
			require.Len(t, all, 4)
			assert.Equal(t, []any{"a-2", "b-1", "a-1"}, exportedRequestIds(all))
			assert.Equal(t, "primary", all[2]["channel_name"])
			assert.Contains(t, all[2]["other"], "admin_info")
			assert.Equal(t, true, all[3]["success"])
		})
	}
}

func TestLogExportRules(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, _ := newAuditTestDatabase(t, "sqlite", "")
	useLogExportDatabases(t, db, db, common.DatabaseTypeSQLite, common.DatabaseTypeSQLite)
	require.NoError(t, db.AutoMigrate(&model.Channel{}, &model.Log{}, &model.QuotaData{}))
	now := time.Now().Unix()
	seedExportLogs(t, db, db, now)
	logSetting := operation_setting.GetLogSetting()
	previousSetting := *logSetting
	t.Cleanup(func() { *logSetting = previousSetting })
	recent := fmt.Sprintf("start_timestamp=%d&end_timestamp=%d", now-2*24*3600, now)
	tooLong := fmt.Sprintf("start_timestamp=%d&end_timestamp=%d", now-366*24*3600, now)

	t.Run("time range", func(t *testing.T) {
		rejected := callLogHandler(t, ExportAllLogs, 3, common.RoleAdminUser, tooLong)
		require.Len(t, rejected, 1)
		assert.Equal(t, false, rejected[0]["success"])
		assert.Equal(t, "The time range cannot exceed {{days}} days", rejected[0]["message_key"])
		assert.Equal(t, map[string]any{"days": float64(365)}, rejected[0]["message_params"])

		assert.Equal(t, false, callLogHandler(t, GetUserLogs, 1, common.RoleCommonUser, tooLong)[0]["success"])
		assert.Equal(t, false, callLogHandler(t, GetLogsSelfStat, 1, common.RoleCommonUser, tooLong)[0]["success"])
		assert.Equal(t, true, callLogHandler(t, GetUserLogs, 3, common.RoleAdminUser, tooLong)[0]["success"], "administrators search their own logs without a limit")

		// The dashboard follows the same range instead of its old one-month limit.
		fortyDays := fmt.Sprintf("start_timestamp=%d&end_timestamp=%d", now-40*24*3600, now)
		for _, handler := range []gin.HandlerFunc{GetUserQuotaDates, GetUserFlowQuotaDates} {
			assert.Equal(t, "The time range cannot exceed {{days}} days", callLogHandler(t, handler, 1, common.RoleCommonUser, tooLong)[0]["message_key"])
			assert.Equal(t, true, callLogHandler(t, handler, 1, common.RoleCommonUser, fortyDays)[0]["success"])
		}

		// Without a start, a user's search reaches back the whole range.
		listed := callLogHandler(t, GetUserLogs, 1, common.RoleCommonUser, "")[0]
		assert.Equal(t, true, listed["success"])
		assert.EqualValues(t, 2, listed["data"].(map[string]any)["total"])

		logSetting.MaxRangeDays = 400
		assert.Equal(t, true, callLogHandler(t, GetUserLogs, 1, common.RoleCommonUser, tooLong)[0]["success"])
		logSetting.MaxRangeDays = previousSetting.MaxRangeDays
	})

	t.Run("user export switch", func(t *testing.T) {
		logSetting.UserExportEnabled = false
		t.Cleanup(func() { logSetting.UserExportEnabled = previousSetting.UserExportEnabled })
		disabled := callLogHandler(t, ExportUserLogs, 1, common.RoleCommonUser, recent)
		require.Len(t, disabled, 1)
		assert.Equal(t, "Log export is disabled", disabled[0]["message_key"])
		assert.Equal(t, true, callLogHandler(t, ExportUserLogs, 3, common.RoleAdminUser, recent)[0]["success"], "administrators export their own logs even when users cannot")
	})

	t.Run("one export per user", func(t *testing.T) {
		release, ok, err := service.AcquireLogExportLock(1)
		require.NoError(t, err)
		require.True(t, ok)
		busy := callLogHandler(t, ExportUserLogs, 1, common.RoleCommonUser, recent)
		require.Len(t, busy, 1)
		assert.Equal(t, "Another log export is running. Try again after it finishes.", busy[0]["message_key"])
		other := callLogHandler(t, ExportUserLogs, 2, common.RoleCommonUser, recent)
		assert.Equal(t, true, other[len(other)-1]["success"], "other users are not blocked")
		release()
		assert.Len(t, callLogHandler(t, ExportUserLogs, 1, common.RoleCommonUser, recent), 3)
	})
}

func TestLogStatsRequestKeyRenamed(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, _ := newAuditTestDatabase(t, "sqlite", "")
	useLogExportDatabases(t, db, db, common.DatabaseTypeSQLite, common.DatabaseTypeSQLite)
	require.NoError(t, db.AutoMigrate(&model.Log{}))
	now := time.Now().Unix()
	const renamed = `{"request_key_rename":["rename a -> b"]}`
	require.NoError(t, db.Create([]model.Log{
		{Username: "alice", Type: model.LogTypeConsume, CreatedAt: now - 10, Quota: 5, PromptTokens: 8, CompletionTokens: 4, Other: renamed},
		{Username: "bob", Type: model.LogTypeConsume, CreatedAt: now - 10, Quota: 7, PromptTokens: 12, CompletionTokens: 8, Other: renamed},
		{Username: "alice", Type: model.LogTypeConsume, CreatedAt: now - 10, Quota: 100, PromptTokens: 100, Other: `{}`},
		{Username: "alice", Type: model.LogTypeError, CreatedAt: now - 10, Quota: 999, PromptTokens: 999, Other: renamed},
	}).Error)
	query := fmt.Sprintf("type=%d&start_timestamp=%d&end_timestamp=%d", model.LogTypeError, now-3600, now+60)
	for _, tc := range []struct {
		name    string
		handler gin.HandlerFunc
		flag    string
		want    model.Stat
	}{
		{"admin renamed", GetLogsStat, "&request_key_rename=true", model.Stat{Quota: 12, Rpm: 2, Tpm: 32}},
		{"admin absent", GetLogsStat, "", model.Stat{Quota: 112, Rpm: 3, Tpm: 132}},
		{"admin false", GetLogsStat, "&request_key_rename=false", model.Stat{Quota: 112, Rpm: 3, Tpm: 132}},
		{"self renamed", GetLogsSelfStat, "&request_key_rename=true&username=bob", model.Stat{Quota: 5, Rpm: 1, Tpm: 12}},
		{"self absent", GetLogsSelfStat, "", model.Stat{Quota: 105, Rpm: 2, Tpm: 112}},
		{"self false", GetLogsSelfStat, "&request_key_rename=false", model.Stat{Quota: 105, Rpm: 2, Tpm: 112}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := callLogHandler(t, func(c *gin.Context) {
				c.Set("username", "alice")
				tc.handler(c)
			}, 1, common.RoleCommonUser, query+tc.flag)[0]
			require.Equal(t, true, response["success"])
			data := response["data"].(map[string]any)
			assert.EqualValues(t, tc.want.Quota, data["quota"])
			assert.EqualValues(t, tc.want.Rpm, data["rpm"])
			assert.EqualValues(t, tc.want.Tpm, data["tpm"])
		})
	}
}

func TestAcquireLogExportLock(t *testing.T) {
	for _, useRedis := range []bool{false, true} {
		t.Run(fmt.Sprintf("redis=%v", useRedis), func(t *testing.T) {
			previousRedis, previousClient := common.RedisEnabled, common.RDB
			common.RedisEnabled = useRedis
			if useRedis {
				server := miniredis.RunT(t)
				common.RDB = redis.NewClient(&redis.Options{Addr: server.Addr()})
				require.NoError(t, common.RDB.Ping(context.Background()).Err())
			}
			t.Cleanup(func() { common.RedisEnabled, common.RDB = previousRedis, previousClient })

			release, ok, err := service.AcquireLogExportLock(1)
			require.NoError(t, err)
			require.True(t, ok)
			_, ok, err = service.AcquireLogExportLock(1)
			require.NoError(t, err)
			assert.False(t, ok, "a second export of the same user must wait")
			releaseOther, ok, err := service.AcquireLogExportLock(2)
			require.NoError(t, err)
			assert.True(t, ok)
			releaseOther()
			release()
			releaseAgain, ok, err := service.AcquireLogExportLock(1)
			require.NoError(t, err)
			assert.True(t, ok, "a finished export frees the user")
			releaseAgain()
		})
	}
}

func TestLogTokenRangeDatabaseMatrix(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previousMaster := common.IsMasterNode
	common.IsMasterNode = true
	t.Cleanup(func() { common.IsMasterNode = previousMaster })
	for _, dialect := range []struct {
		kind, env string
		typ       common.DatabaseType
	}{
		{"sqlite", "", common.DatabaseTypeSQLite},
		{"mysql", "AUDIT_MYSQL_DSN", common.DatabaseTypeMySQL},
		{"postgres", "AUDIT_POSTGRES_DSN", common.DatabaseTypePostgreSQL},
		{"clickhouse", "AUDIT_CLICKHOUSE_DSN", common.DatabaseTypeClickHouse},
	} {
		t.Run(dialect.kind, func(t *testing.T) {
			dsn := os.Getenv(dialect.env)
			if dialect.env != "" && dsn == "" {
				t.Skip(dialect.env + " is not configured")
			}
			db, isolatedDSN := newAuditTestDatabase(t, dialect.kind, dsn)
			mainDB, mainType := db, dialect.typ
			if dialect.kind == "clickhouse" {
				mainDB, _ = newAuditTestDatabase(t, "sqlite", "")
				mainType = common.DatabaseTypeSQLite
			}
			useLogExportDatabases(t, mainDB, db, mainType, dialect.typ)
			require.NoError(t, mainDB.AutoMigrate(&model.Channel{}))
			if dialect.kind == "clickhouse" {
				t.Setenv("LOG_SQL_DSN", isolatedDSN)
				require.NoError(t, model.InitLogDB())
			} else {
				require.NoError(t, db.AutoMigrate(&model.Log{}))
			}
			versionSQL := "SELECT version()"
			if dialect.kind == "sqlite" {
				versionSQL = "SELECT sqlite_version()"
			}
			var version string
			require.NoError(t, model.LOG_DB.Raw(versionSQL).Scan(&version).Error)
			t.Logf("log database: %s %s", dialect.kind, version)
			now := time.Now().Unix()
			logs := []model.Log{
				{UserId: 1, Username: "alice", Type: model.LogTypeConsume, CreatedAt: now - 10, RequestId: "zero", Quota: 1},
				{UserId: 1, Username: "alice", Type: model.LogTypeConsume, CreatedAt: now - 9, RequestId: "low", PromptTokens: 10, Quota: 2},
				{UserId: 1, Username: "alice", Type: model.LogTypeConsume, CreatedAt: now - 8, RequestId: "high", PromptTokens: 20, CompletionTokens: 5, Quota: 3},
				{UserId: 1, Username: "alice", Type: model.LogTypeConsume, CreatedAt: now - 7, RequestId: "upper", PromptTokens: 30, CompletionTokens: 10, Quota: 4},
				{UserId: 2, Username: "bob", Type: model.LogTypeConsume, CreatedAt: now - 6, RequestId: "other-user", PromptTokens: 15, Quota: 5},
				{UserId: 1, Username: "alice", Type: model.LogTypeError, CreatedAt: now - 5, RequestId: "error", RetryTriggered: true},
				{UserId: 1, Username: "alice", Type: model.LogTypeConsume, CreatedAt: now - 3600, RequestId: "old", PromptTokens: 10, Quota: 100},
			}
			for i := range logs {
				logs[i].SessionID = logs[i].RequestId
				if logs[i].RequestId == "old" {
					logs[i].SessionID = "low"
				}
				require.NoError(t, model.LOG_DB.Create(&logs[i]).Error)
			}
			base := fmt.Sprintf("start_timestamp=%d&end_timestamp=%d&type=2", now-60, now+60)
			for _, tc := range []struct {
				name, filter string
				ids          []any
				quota, tpm   int
			}{
				{"absent", "", []any{"upper", "high", "low", "zero"}, 10, 75},
				{"empty", "&prompt_tokens_min=&completion_tokens_max=", []any{"upper", "high", "low", "zero"}, 10, 75},
				{"output zero", "&completion_tokens_min=0&completion_tokens_max=0", []any{"low", "zero"}, 3, 10},
				{"input zero", "&prompt_tokens_min=0&prompt_tokens_max=0", []any{"zero"}, 1, 0},
				{"lower only", "&completion_tokens_min=5", []any{"upper", "high"}, 7, 65},
				{"upper only", "&completion_tokens_max=5", []any{"high", "low", "zero"}, 6, 35},
				{"inclusive input", "&prompt_tokens_min=10&prompt_tokens_max=20", []any{"high", "low"}, 5, 35},
				{"both ranges", "&prompt_tokens_min=10&prompt_tokens_max=20&completion_tokens_min=0&completion_tokens_max=0", []any{"low"}, 2, 10},
				{"equal bounds", "&completion_tokens_min=5&completion_tokens_max=5", []any{"high"}, 3, 25},
				{"no matches", "&prompt_tokens_min=31", []any{}, 0, 0},
				{"safe integer", "&prompt_tokens_max=9007199254740991", []any{"upper", "high", "low", "zero"}, 10, 75},
			} {
				t.Run(tc.name, func(t *testing.T) {
					for _, admin := range []bool{false, true} {
						listHandler, exportHandler, statHandler := GetUserLogs, ExportUserLogs, GetLogsSelfStat
						query, role := base+tc.filter+"&username=bob", common.RoleCommonUser
						if admin {
							listHandler, exportHandler, statHandler = GetAllLogs, ExportAllLogs, GetLogsStat
							query, role = base+tc.filter+"&username=alice", common.RoleAdminUser
						}
						listed := callLogHandler(t, listHandler, 1, role, query+"&page_size=1")[0]
						require.Equal(t, true, listed["success"])
						page := listed["data"].(map[string]any)
						assert.EqualValues(t, len(tc.ids), page["total"])
						if len(tc.ids) > 0 {
							items := page["items"].([]any)
							require.Len(t, items, 1)
							assert.Equal(t, tc.ids[0], items[0].(map[string]any)["request_id"])
						}
						exported := callLogHandler(t, exportHandler, 1, role, query)
						require.Equal(t, true, exported[len(exported)-1]["success"])
						assert.Equal(t, tc.ids, exportedRequestIds(exported))
						response := callLogHandler(t, func(c *gin.Context) {
							c.Set("username", "alice")
							statHandler(c)
						}, 1, role, query)[0]
						require.Equal(t, true, response["success"])
						stat := response["data"].(map[string]any)
						assert.EqualValues(t, tc.quota, stat["quota"])
						assert.EqualValues(t, len(tc.ids), stat["rpm"])
						assert.EqualValues(t, tc.tpm, stat["tpm"])
						if admin {
							assert.EqualValues(t, len(tc.ids), stat["consume"])
							analysis := callLogHandler(t, GetLogsAnalysis, 1, role, query)[0]
							require.Equal(t, true, analysis["success"])
							assert.EqualValues(t, len(tc.ids), analysis["data"].(map[string]any)["scanned"])
						}
					}
				})
			}
			if dialect.kind == "clickhouse" {
				t.Run("sessions match request ranges rather than lifetime totals", func(t *testing.T) {
					query := base + "&prompt_tokens_min=10&prompt_tokens_max=20&completion_tokens_max=0"
					response := callLogHandler(t, GetUserLogSessions, 1, common.RoleCommonUser, query)[0]
					require.Equal(t, true, response["success"])
					data := response["data"].(map[string]any)
					require.Equal(t, true, data["enabled"])
					assert.EqualValues(t, 1, data["total"])
					assert.EqualValues(t, 110, data["total_tokens_sum"])
					assert.EqualValues(t, 10, data["range_total_tokens_sum"])
				})
			}
			t.Run("zero output includes error logs when type is unrestricted", func(t *testing.T) {
				query := fmt.Sprintf("start_timestamp=%d&completion_tokens_max=0", now-60)
				listed := callLogHandler(t, GetUserLogs, 1, common.RoleCommonUser, query)[0]
				require.Equal(t, true, listed["success"])
				assert.EqualValues(t, 3, listed["data"].(map[string]any)["total"])
			})
		})
	}
}

func TestLogTokenRangeInvalidQuery(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, query := range []string{
		"prompt_tokens_min=-1", "completion_tokens_max=1.5", "prompt_tokens_min=abc",
		"completion_tokens_max=9223372036854775808", "prompt_tokens_min=9007199254740992",
		"prompt_tokens_min=20&prompt_tokens_max=10", "completion_tokens_min=1&completion_tokens_max=0",
		"prompt_tokens_min=1e2", "completion_tokens_min=%2B1", "prompt_tokens_max=1&prompt_tokens_max=2",
	} {
		t.Run(query, func(t *testing.T) {
			for _, handler := range []gin.HandlerFunc{GetAllLogs, GetUserLogs, ExportAllLogs, ExportUserLogs, GetLogsStat, GetLogsSelfStat, GetLogsAnalysis, GetLogSessions, GetUserLogSessions, GetCacheSkeletonSessionsAnalysis} {
				recorder := httptest.NewRecorder()
				ctx, _ := gin.CreateTestContext(recorder)
				ctx.Request = httptest.NewRequest(http.MethodGet, "/api/log?"+query, nil)
				ctx.Set("id", 1)
				ctx.Set("role", common.RoleAdminUser)
				handler(ctx)
				assert.Equal(t, http.StatusBadRequest, recorder.Code)
				var response map[string]any
				require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
				assert.Equal(t, false, response["success"])
				assert.Equal(t, "Invalid token range filter", response["message_key"])
			}
		})
	}
}

// The retry_rule keyword is admin-only and is kept whole: a description may
// contain commas, which must not split it into several keywords.
func TestLogFilterRetryRuleQuery(t *testing.T) {
	gin.SetMode(gin.TestMode)
	parse := func(query string, admin bool) model.LogFieldFilter {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(http.MethodGet, "/api/log/?"+query, nil)
		filter, err := logFilterFromQuery(c, admin)
		require.NoError(t, err)
		return filter.RetryRule
	}

	assert.Equal(t, model.LogFieldFilter{Values: []string{"case2 a,b"}}, parse("retry_rule=case2+a%2Cb", true))
	assert.Equal(t, model.LogFieldFilter{Values: []string{"case2"}, Exclude: true}, parse("retry_rule=case2&retry_rule_op=exclude", true))
	assert.Empty(t, parse("retry_rule=%20%20", true).Values, "blank keyword is no filter")
	assert.Empty(t, parse("retry_rule=case2", false).Values, "non-admin cannot filter by retry rule")
}
