package relay

import (
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"

	"github.com/gin-gonic/gin"
	"github.com/tidwall/gjson"
)

// sessionIDNotFound is the sentinel stored for a session-capable request that
// carried no resolvable session identifier. Writing a concrete value (instead
// of leaving the key absent) keeps "no session id" requests searchable.
const sessionIDNotFound = "notfound"

// recordRequestSessionID stashes the request's session identifier and its
// source label on the gin context so the consume/error log can persist them
// under other.session_id / other.session_id_source. Only session-capable relay
// paths call this; an empty value is normalized to the "notfound" sentinel (and
// no source is recorded).
func recordRequestSessionID(c *gin.Context, sessionID, source string) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		common.SetContextKey(c, constant.ContextKeySessionID, sessionIDNotFound)
		return
	}
	common.SetContextKey(c, constant.ContextKeySessionID, sessionID)
	if source = strings.TrimSpace(source); source != "" {
		common.SetContextKey(c, constant.ContextKeySessionIDSource, source)
	}
}

// claudeSessionID reads the session_id embedded in the final metadata.user_id
// blob (either the client's own value or the one we injected). A string that
// cannot be decoded as a blob is used as the session ID, up to 128 characters.
func claudeSessionID(jsonData []byte) string {
	raw := gjson.GetBytes(jsonData, "metadata.user_id")
	if !raw.Exists() {
		return ""
	}
	value := strings.TrimSpace(raw.String())
	var blob claudeMetadataUserID
	if err := common.UnmarshalJsonStr(value, &blob); err == nil {
		return strings.TrimSpace(blob.SessionID)
	}
	if raw.Type != gjson.String {
		return ""
	}
	// Match the character limit of logs.session_id without splitting UTF-8.
	const maxSessionIDChars = 128
	if len(value) > maxSessionIDChars {
		chars := 0
		for offset := range value {
			if chars == maxSessionIDChars {
				return strings.TrimSpace(value[:offset])
			}
			chars++
		}
	}
	return value
}

// responsesSessionID resolves the session identifier and its source for an
// OpenAI Responses request: prompt_cache_key first, then
// client_metadata.session_id.
func responsesSessionID(req *dto.OpenAIResponsesRequest) (string, string) {
	if req == nil {
		return "", ""
	}
	if len(req.PromptCacheKey) > 0 {
		if v := strings.TrimSpace(gjson.ParseBytes(req.PromptCacheKey).String()); v != "" {
			return v, "prompt_cache_key"
		}
	}
	if len(req.ClientMetadata) > 0 {
		if v := strings.TrimSpace(gjson.GetBytes(req.ClientMetadata, "session_id").String()); v != "" {
			return v, "client_metadata.session_id"
		}
	}
	return "", ""
}
