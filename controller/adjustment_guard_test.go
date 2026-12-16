package controller

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
)

func TestMaybeApplyAdjustmentGuard(t *testing.T) {
	gin.SetMode(gin.TestMode)
	setting := operation_setting.GetAdjustmentGuardSetting()
	previousEnabled, previousGrace := setting.Enabled, setting.GraceSeconds
	setting.Enabled = true
	setting.GraceSeconds = 3600
	t.Cleanup(func() {
		setting.Enabled = previousEnabled
		setting.GraceSeconds = previousGrace
	})

	upstream400 := types.NewErrorWithStatusCode(
		errors.New("upstream rejected the request"),
		types.ErrorCodeBadResponseStatusCode, http.StatusBadRequest)
	local400 := types.NewErrorWithStatusCode(
		errors.New("gateway validation failed"),
		types.ErrorCodeInvalidRequest, http.StatusBadRequest)
	upstream500 := types.NewErrorWithStatusCode(
		errors.New("upstream error"),
		types.ErrorCodeBadResponseStatusCode, http.StatusInternalServerError)

	tests := []struct {
		name        string
		info        *relaycommon.RelayInfo
		apiErr      *types.NewAPIError
		wantTrigger bool
	}{
		{
			name: "upstream 400 with a recently changed rule applied",
			info: &relaycommon.RelayInfo{
				AdjustFlags: relaycommon.AdjustmentNormalizeContentShape |
					relaycommon.AdjustmentFallbackCacheBreakpoint,
				RecentAdjustments: relaycommon.AdjustmentFallbackCacheBreakpoint,
			},
			apiErr:      upstream400,
			wantTrigger: true,
		},
		{
			name: "status-code mapping that rewrote an upstream 400 still triggers",
			info: &relaycommon.RelayInfo{
				AdjustFlags:       relaycommon.AdjustmentNormalizeContentShape,
				RecentAdjustments: relaycommon.AdjustmentNormalizeContentShape,
			},
			apiErr: func() *types.NewAPIError {
				mapped := types.NewErrorWithStatusCode(
					errors.New("upstream rejected the request"),
					types.ErrorCodeBadResponseStatusCode, http.StatusTooManyRequests)
				mapped.OriginalStatusCode = http.StatusBadRequest
				return mapped
			}(),
			wantTrigger: true,
		},
		{
			name: "non-400 upstream status mapped to 400 does not trigger",
			info: &relaycommon.RelayInfo{
				AdjustFlags:       relaycommon.AdjustmentNormalizeContentShape,
				RecentAdjustments: relaycommon.AdjustmentNormalizeContentShape,
			},
			apiErr: func() *types.NewAPIError {
				mapped := types.NewErrorWithStatusCode(
					errors.New("upstream rejected the request"),
					types.ErrorCodeBadResponseStatusCode, http.StatusBadRequest)
				mapped.OriginalStatusCode = http.StatusTooManyRequests
				return mapped
			}(),
		},
		{
			name: "recent rule configured but not applied",
			info: &relaycommon.RelayInfo{
				AdjustFlags:       relaycommon.AdjustmentNormalizeContentShape,
				RecentAdjustments: relaycommon.AdjustmentFallbackCacheBreakpoint,
			},
			apiErr: upstream400,
		},
		{
			name: "applied rule is not recent",
			info: &relaycommon.RelayInfo{
				AdjustFlags: relaycommon.AdjustmentNormalizeContentShape,
			},
			apiErr: upstream400,
		},
		{
			name: "gateway-local 400 is not retried",
			info: &relaycommon.RelayInfo{
				AdjustFlags:       relaycommon.AdjustmentNormalizeContentShape,
				RecentAdjustments: relaycommon.AdjustmentNormalizeContentShape,
			},
			apiErr: local400,
		},
		{
			name: "upstream 500 is not a guard trigger",
			info: &relaycommon.RelayInfo{
				AdjustFlags:       relaycommon.AdjustmentNormalizeContentShape,
				RecentAdjustments: relaycommon.AdjustmentNormalizeContentShape,
			},
			apiErr: upstream500,
		},
		{
			name: "guard only fires once per request",
			info: &relaycommon.RelayInfo{
				AdjustFlags:         relaycommon.AdjustmentNormalizeContentShape,
				RecentAdjustments:   relaycommon.AdjustmentNormalizeContentShape,
				AdjustmentGuardDone: true,
			},
			apiErr: upstream400,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/messages", nil).
				WithContext(context.Background())
			channel := &model.Channel{Id: 7, Name: "test-channel"}
			retryParam := &service.RetryParam{Retry: common.GetPointer(0)}
			adjustFlagsBefore := test.info.AdjustFlags

			got := maybeApplyAdjustmentGuard(c, test.info, channel, test.apiErr, retryParam)

			assert.Equal(t, test.wantTrigger, got)
			if !test.wantTrigger {
				assert.Zero(t, test.info.SuppressAdjustments)
				return
			}
			assert.True(t, test.info.AdjustmentGuardDone)
			assert.True(t, test.info.AdjustmentGuardActive)
			assert.Equal(t, adjustFlagsBefore&test.info.RecentAdjustments, test.info.AdjustmentGuardTriggered)
			assert.Equal(t, test.info.AdjustmentGuardTriggered, test.info.SuppressAdjustments)
			assert.Equal(t, 0, retryParam.GetRetry())
			// A second evaluation must not fire again.
			assert.False(t, maybeApplyAdjustmentGuard(c, test.info, channel, test.apiErr, retryParam))
		})
	}

	t.Run("response already started is not retried", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Writer.Write([]byte("partial response"))
		c.Request = httptest.NewRequest(http.MethodPost, "/v1/messages", nil).
			WithContext(context.Background())
		info := &relaycommon.RelayInfo{
			AdjustFlags:       relaycommon.AdjustmentNormalizeContentShape,
			RecentAdjustments: relaycommon.AdjustmentNormalizeContentShape,
		}
		channel := &model.Channel{Id: 7, Name: "test-channel"}
		retryParam := &service.RetryParam{Retry: common.GetPointer(0)}

		assert.False(t, maybeApplyAdjustmentGuard(c, info, channel, upstream400, retryParam))
		assert.False(t, info.AdjustmentGuardDone)
		assert.Zero(t, info.SuppressAdjustments)
	})

	t.Run("disabled guard never triggers", func(t *testing.T) {
		setting.Enabled = false
		t.Cleanup(func() { setting.Enabled = true })
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodPost, "/v1/messages", nil).
			WithContext(context.Background())
		info := &relaycommon.RelayInfo{
			AdjustFlags:       relaycommon.AdjustmentNormalizeContentShape,
			RecentAdjustments: relaycommon.AdjustmentNormalizeContentShape,
		}
		channel := &model.Channel{Id: 7, Name: "test-channel"}
		retryParam := &service.RetryParam{Retry: common.GetPointer(0)}

		assert.False(t, maybeApplyAdjustmentGuard(c, info, channel, upstream400, retryParam))
		assert.False(t, info.AdjustmentGuardDone)
	})
}

func TestRecordAdjustmentGuardOutcome(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/messages", nil).
		WithContext(context.Background())
	channel := &model.Channel{Id: 7, Name: "test-channel"}
	info := &relaycommon.RelayInfo{
		AdjustmentGuardActive:    true,
		AdjustmentGuardTriggered: relaycommon.AdjustmentFixVolatileBreakpoint,
	}

	recordAdjustmentGuardOutcome(c, info, channel, true)
	assert.Equal(t, "retry_success", info.AdjustmentGuardOutcome)
	assert.False(t, info.AdjustmentGuardActive)

	// Recording is one-shot: a later failure must not overwrite the outcome.
	recordAdjustmentGuardOutcome(c, info, channel, false)
	assert.Equal(t, "retry_success", info.AdjustmentGuardOutcome)
}
