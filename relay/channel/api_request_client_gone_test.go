package channel

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newClientGoneTestContext(t *testing.T) (*gin.Context, context.CancelFunc) {
	t.Helper()
	service.InitHttpClient()
	gin.SetMode(gin.TestMode)
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	clientCtx, cancel := context.WithCancel(context.Background())
	ctx.Request = httptest.NewRequest(http.MethodPost, "/v1/messages", nil).WithContext(clientCtx)
	return ctx, cancel
}

func TestDoRequestAbortsClaudeStreamWhenClientLeavesBeforeStatus(t *testing.T) {
	upstreamCanceled := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Consuming the body lets the server notice the gateway closing the connection.
		_, _ = io.ReadAll(r.Body)
		select {
		case <-r.Context().Done():
			close(upstreamCanceled)
		case <-time.After(10 * time.Second):
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer upstream.Close()

	c, cancelClient := newClientGoneTestContext(t)
	req, err := http.NewRequest(http.MethodPost, upstream.URL, bytes.NewReader([]byte("{}")))
	require.NoError(t, err)
	info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{}, IsStream: true, RelayFormat: types.RelayFormatClaude}

	time.AfterFunc(100*time.Millisecond, cancelClient)
	start := time.Now()
	resp, err := doRequest(c, req, info)

	require.Nil(t, resp)
	require.True(t, errors.Is(err, ErrClientGoneBeforeResponse))
	assert.True(t, types.IsSkipRetryError(err.(*types.NewAPIError)))
	assert.Less(t, time.Since(start), 5*time.Second)
	select {
	case <-upstreamCanceled:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream request was not aborted")
	}
}

func TestDoRequestKeepsClaudeStreamBodyAfterStatus(t *testing.T) {
	releaseBody := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-releaseBody
		_, _ = io.WriteString(w, "data: done\n\n")
	}))
	defer upstream.Close()

	c, cancelClient := newClientGoneTestContext(t)
	req, err := http.NewRequest(http.MethodPost, upstream.URL, bytes.NewReader([]byte("{}")))
	require.NoError(t, err)
	info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{}, IsStream: true, RelayFormat: types.RelayFormatClaude}

	resp, err := doRequest(c, req, info)
	require.NoError(t, err)
	defer resp.Body.Close()

	// Once the status arrived the stream handler owns the body; a later client
	// disconnect must not cut it, so the final usage can still be read.
	cancelClient()
	close(releaseBody)
	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	assert.Equal(t, "data: done\n\n", string(body))
}

func TestDoRequestKeepsNonClaudeStreamWaitingForStatus(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(300 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	c, cancelClient := newClientGoneTestContext(t)
	req, err := http.NewRequest(http.MethodPost, upstream.URL, bytes.NewReader([]byte("{}")))
	require.NoError(t, err)
	info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{}, IsStream: true, RelayFormat: types.RelayFormatOpenAI}

	time.AfterFunc(50*time.Millisecond, cancelClient)
	resp, err := doRequest(c, req, info)
	require.NoError(t, err)
	defer resp.Body.Close()
	assert.Equal(t, http.StatusOK, resp.StatusCode)
}
