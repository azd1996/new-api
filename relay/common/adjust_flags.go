package common

import (
	"strings"

	"github.com/QuantumNous/new-api/common"
)

// AdjustmentFlag is a bitmask of the request adjustments the gateway applied
// to one relay attempt. A flag is set only when the adjustment actually
// rewrote the outbound request, not merely when it was configured, so a log
// answers "did this feature do work on this request?".
type AdjustmentFlag uint64

const (
	AdjustmentNormalizeContentShape AdjustmentFlag = 1 << iota
	AdjustmentFallbackCacheBreakpoint
	AdjustmentFixVolatileBreakpoint
	AdjustmentStableBaseBreakpoint
	AdjustmentRetainPreviousBreakpoint
	AdjustmentForceExtendedTTL
)

// adjustmentFlagTokens lists one token per flag in bit order. Tokens match the
// corresponding operation-setting names so operators can correlate logs with
// configuration.
var adjustmentFlagTokens = []struct {
	flag  AdjustmentFlag
	token string
}{
	{AdjustmentNormalizeContentShape, common.AdjustmentTokenNormalizeContentShape},
	{AdjustmentFallbackCacheBreakpoint, common.AdjustmentTokenFallbackCacheBreakpoint},
	{AdjustmentFixVolatileBreakpoint, common.AdjustmentTokenFixVolatileBreakpoint},
	{AdjustmentStableBaseBreakpoint, common.AdjustmentTokenStableBaseBreakpoint},
	{AdjustmentRetainPreviousBreakpoint, common.AdjustmentTokenRetainPreviousBreakpoint},
	{AdjustmentForceExtendedTTL, common.AdjustmentTokenForceExtendedTTL},
}

// Has reports whether the mask includes every flag in other.
func (f AdjustmentFlag) Has(other AdjustmentFlag) bool {
	return f&other == other
}

// Tokens returns the tokens for every set flag in bit order, or nil when no
// flag is set.
func (f AdjustmentFlag) Tokens() []string {
	var tokens []string
	for _, entry := range adjustmentFlagTokens {
		if f&entry.flag != 0 {
			tokens = append(tokens, entry.token)
		}
	}
	return tokens
}

// ParseAdjustmentFlags converts comma-separated tokens (as sent by the admin
// log filter) into a mask. Unknown tokens are ignored.
func ParseAdjustmentFlags(tokens []string) AdjustmentFlag {
	var mask AdjustmentFlag
	for _, token := range tokens {
		token = strings.TrimSpace(token)
		for _, entry := range adjustmentFlagTokens {
			if token == entry.token {
				mask |= entry.flag
				break
			}
		}
	}
	return mask
}
