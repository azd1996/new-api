package relay

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestClaudeClientGoneBeforeResponseUsageEstimatesInput(t *testing.T) {
	gin.SetMode(gin.TestMode)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	clientCtx, cancel := context.WithCancel(context.Background())
	cancel()
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/messages", nil).WithContext(clientCtx)

	info := &relaycommon.RelayInfo{
		ChannelMeta: &relaycommon.ChannelMeta{UpstreamModelName: "claude-sonnet-4"},
		IsStream:    true,
		RelayFormat: types.RelayFormatClaude,
	}
	info.SetEstimatePromptTokens(321)

	usage := claudeClientGoneBeforeResponseUsage(c, info)

	require.NotNil(t, usage)
	assert.Equal(t, 321, usage.PromptTokens)
	assert.Equal(t, 0, usage.CompletionTokens)
	require.NotNil(t, info.StreamUsageEstimate)
	assert.True(t, info.StreamUsageEstimate.Input)
	assert.Equal(t, 321, info.StreamUsageEstimate.InputTokens)
	assert.False(t, info.StreamUsageEstimate.Output)
	assert.Equal(t, relaycommon.StreamEndReasonClientGone, info.StreamStatus.EndReason)
}
