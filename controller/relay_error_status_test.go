package controller

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// TestWriteRelayErrorCustomerStatusOverride pins the client-visible status
// rewriting: only 4xx/5xx errors of the customer's configured models are
// rewritten, preserved statuses stay untouched, and the error object keeps the
// real status for logs, metrics and retry decisions.
func TestWriteRelayErrorCustomerStatusOverride(t *testing.T) {
	gin.SetMode(gin.TestMode)
	originalDB := model.DB
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	model.DB = db
	t.Cleanup(func() { model.DB = originalDB })
	require.NoError(t, db.AutoMigrate(&model.Customer{}))

	customer := &model.Customer{
		CustomerId: "writer-status-override-customer",
		ErrorStatusOverride: &model.CustomerErrorStatusOverride{
			Enabled:       true,
			Preserve:      []int{http.StatusUnauthorized},
			ModelPrefixes: []string{"claude-"},
		},
	}
	require.NoError(t, customer.Insert())
	t.Cleanup(func() { require.NoError(t, model.DeleteCustomerById(customer.Id)) })

	for _, tc := range []struct {
		name      string
		status    int
		modelName string
		format    types.RelayFormat
		expected  int
	}{
		{"upstream 500 masked to default 400", http.StatusInternalServerError, "claude-opus-4", types.RelayFormatOpenAI, http.StatusBadRequest},
		{"upstream 529 masked to default 400", 529, "claude-sonnet-4", types.RelayFormatOpenAI, http.StatusBadRequest},
		{"preserved 401 stays", http.StatusUnauthorized, "claude-opus-4", types.RelayFormatOpenAI, http.StatusUnauthorized},
		{"model out of scope stays", http.StatusInternalServerError, "gpt-4o", types.RelayFormatOpenAI, http.StatusInternalServerError},
		{"success status stays", http.StatusOK, "claude-opus-4", types.RelayFormatOpenAI, http.StatusOK},
		{"claude format masked", http.StatusInternalServerError, "claude-opus-4", types.RelayFormatClaude, http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/messages", nil)
			common.SetContextKey(c, constant.ContextKeyTokenCustomerID, customer.CustomerId)
			common.SetContextKey(c, constant.ContextKeyOriginalModel, tc.modelName)

			apiError := types.NewErrorWithStatusCode(
				assert.AnError, types.ErrorCodeBadResponseStatusCode, tc.status)
			writeRelayError(c, tc.format, apiError, nil)

			assert.Equal(t, tc.expected, recorder.Code)
			assert.Equal(t, tc.status, apiError.StatusCode,
				"the real status must remain on the error object for logs and retries")
			assert.Equal(t, "application/json; charset=utf-8", recorder.Header().Get("Content-Type"))
		})
	}
}
