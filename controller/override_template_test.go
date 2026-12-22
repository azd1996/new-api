package controller

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/schema"
)

func TestGetOverrideTemplateUsage(t *testing.T) {
	for _, dialect := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(dialect, func(t *testing.T) {
			var driver gorm.Dialector
			versionQuery := "SELECT version()"
			switch dialect {
			case "sqlite":
				driver = sqlite.Open(":memory:")
				versionQuery = "SELECT sqlite_version()"
			case "mysql":
				dsn := os.Getenv("TEST_MYSQL_DSN")
				if dsn == "" {
					t.Skip("TEST_MYSQL_DSN not configured")
				}
				driver = mysql.Open(dsn)
			case "postgres":
				dsn := os.Getenv("TEST_POSTGRES_DSN")
				if dsn == "" {
					t.Skip("TEST_POSTGRES_DSN not configured")
				}
				driver = postgres.Open(dsn)
			}
			db, err := gorm.Open(driver, &gorm.Config{NamingStrategy: schema.NamingStrategy{TablePrefix: "override_usage_test_"}})
			require.NoError(t, err)
			sqlDB, err := db.DB()
			require.NoError(t, err)
			sqlDB.SetMaxOpenConns(1)
			previousDB := model.DB
			model.DB = db
			t.Cleanup(func() {
				model.DB = previousDB
				assert.NoError(t, db.Migrator().DropTable(&model.Channel{}))
				assert.NoError(t, sqlDB.Close())
			})
			require.NoError(t, db.AutoMigrate(&model.Channel{}))
			var version string
			require.NoError(t, db.Raw(versionQuery).Scan(&version).Error)
			t.Logf("database version: %s", version)

			const name = "共享 + 默认"
			const malformed = `{"param_override_template_refs":["共享 + 默认"],"retry_override_template_refs":3}`
			channels := []model.Channel{
				{Name: "Primary", Status: common.ChannelStatusEnabled, Key: "secret-key", Setting: common.GetPointer(`{"param_override_template_refs":[" 共享 + 默认 ","共享 + 默认"]}`)},
				{Name: "Disabled", Status: common.ChannelStatusManuallyDisabled, Setting: common.GetPointer(`{"param_override_template_refs":["共享 + 默认"]}`)},
				{Name: "Retry", Status: common.ChannelStatusAutoDisabled, Setting: common.GetPointer(`{"retry_override_template_refs":["共享 + 默认"]}`)},
				{Name: "Rename", Status: common.ChannelStatusEnabled, Setting: common.GetPointer(`{"request_key_rename_template_refs":["共享 + 默认"]}`)},
				{Name: "Similar name", Setting: common.GetPointer(`{"param_override_template_refs":["共享 + 默认 2"]}`)},
				{Name: "Malformed settings", Setting: common.GetPointer(malformed)},
				{Name: "Unset settings"},
			}
			require.NoError(t, db.Create(&channels).Error)
			for _, tc := range []struct {
				kind string
				name string
				rows []int
			}{
				{kind: "param", name: " " + name + " ", rows: []int{0, 1}},
				{kind: "retry", name: name, rows: []int{2}},
				{kind: "rename", name: name, rows: []int{3}},
				{kind: "param", name: "not referenced"},
			} {
				t.Run(tc.kind+"/"+tc.name, func(t *testing.T) {
					response := httptest.NewRecorder()
					context, _ := gin.CreateTestContext(response)
					query := url.Values{"kind": {tc.kind}, "name": {tc.name}}
					context.Request = httptest.NewRequest(http.MethodGet, "/api/option/override_template_usage?"+query.Encode(), nil)
					GetOverrideTemplateUsage(context)

					assert.Equal(t, http.StatusOK, response.Code)
					var payload struct {
						Success bool                         `json:"success"`
						Data    []overrideTemplateChannelRef `json:"data"`
					}
					require.NoError(t, common.Unmarshal(response.Body.Bytes(), &payload))
					assert.True(t, payload.Success)
					expected := make([]overrideTemplateChannelRef, 0, len(tc.rows))
					for _, idx := range tc.rows {
						row := channels[idx]
						expected = append(expected, overrideTemplateChannelRef{ID: row.Id, Name: row.Name, Status: row.Status})
					}
					assert.Equal(t, expected, payload.Data)
					assert.NotContains(t, response.Body.String(), "secret-key")
				})
			}

			var untouched model.Channel
			require.NoError(t, db.First(&untouched, channels[5].Id).Error)
			require.NotNil(t, untouched.Setting)
			assert.Equal(t, malformed, *untouched.Setting)
		})
	}
}
