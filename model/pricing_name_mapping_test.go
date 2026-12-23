package model

import (
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupPricingNameMappingDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&Model{}))
	previous := DB
	DB = db
	t.Cleanup(func() {
		DB = previous
	})
	return db
}

func TestValidatePricingNameMapping(t *testing.T) {
	tests := []struct {
		name    string
		raw     string
		wantErr bool
	}{
		{name: "empty mapping is allowed", raw: "", wantErr: false},
		{name: "prefix replacement is allowed", raw: `{"type":"replace_prefix","from":"claude-code-","to":"claude-"}`, wantErr: false},
		{name: "prefix removal is allowed", raw: `{"type":"replace_prefix","from":"claude-code-","to":""}`, wantErr: false},
		{name: "missing prefix is rejected", raw: `{"type":"replace_prefix","from":"","to":"claude-"}`, wantErr: true},
		{name: "unsupported type is rejected", raw: `{"type":"replace_suffix","from":"-code","to":""}`, wantErr: true},
		{name: "invalid json is rejected", raw: `{type:replace_prefix}`, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := ValidatePricingNameMapping(tt.raw)
			if tt.wantErr {
				assert.Error(t, err)
				return
			}
			assert.NoError(t, err)
		})
	}
}

func TestResolvePricingName(t *testing.T) {
	db := setupPricingNameMappingDB(t)

	require.NoError(t, db.Create(&Model{
		ModelName:          "claude-code-opus-5",
		NameRule:           NameRuleExact,
		PricingNameMapping: `{"type":"replace_prefix","from":"claude-code-","to":"claude-"}`,
	}).Error)
	require.NoError(t, db.Create(&Model{
		ModelName:          "gemini-flash-prefix-",
		NameRule:           NameRulePrefix,
		PricingNameMapping: `{"type":"replace_prefix","from":"gemini-flash-","to":"gemini-"}`,
	}).Error)
	require.NoError(t, db.Create(&Model{
		ModelName: "plain-model",
		NameRule:  NameRuleExact,
	}).Error)

	tests := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "exact model applies its prefix replacement",
			in:   "claude-code-opus-5",
			want: "claude-opus-5",
		},
		{
			name: "prefix rule applies to a concrete channel model",
			in:   "gemini-flash-prefix-2.0",
			want: "gemini-prefix-2.0",
		},
		{
			name: "model without mapping keeps its original name",
			in:   "plain-model",
			want: "plain-model",
		},
		{
			name: "unrelated name without metadata keeps its original name",
			in:   "unknown-model",
			want: "unknown-model",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ResolvePricingName(tt.in)
			require.NoError(t, err)
			assert.Equal(t, tt.want, got)
		})
	}
}

func TestResolvePricingNameNonMatchingPrefixKeepsOriginal(t *testing.T) {
	db := setupPricingNameMappingDB(t)
	require.NoError(t, db.Create(&Model{
		ModelName:          "claude-code-opus-5",
		NameRule:           NameRuleExact,
		PricingNameMapping: `{"type":"replace_prefix","from":"gpt-code-","to":"gpt-"}`,
	}).Error)

	got, err := ResolvePricingName("claude-code-opus-5")
	require.NoError(t, err)
	assert.Equal(t, "claude-code-opus-5", got)
}

func TestResolvePricingNameExactWinsOverPrefix(t *testing.T) {
	db := setupPricingNameMappingDB(t)
	require.NoError(t, db.Create(&Model{
		ModelName:          "claude-code-",
		NameRule:           NameRulePrefix,
		PricingNameMapping: `{"type":"replace_prefix","from":"claude-code-","to":"wrong-"}`,
	}).Error)
	require.NoError(t, db.Create(&Model{
		ModelName:          "claude-code-opus-5",
		NameRule:           NameRuleExact,
		PricingNameMapping: `{"type":"replace_prefix","from":"claude-code-","to":"claude-"}`,
	}).Error)

	got, err := ResolvePricingName("claude-code-opus-5")
	require.NoError(t, err)
	assert.Equal(t, "claude-opus-5", got)
}

func TestResolvePricingNameEmptyReplacementFallsBack(t *testing.T) {
	db := setupPricingNameMappingDB(t)
	require.NoError(t, db.Create(&Model{
		ModelName:          "claude-code-opus-5",
		NameRule:           NameRuleExact,
		PricingNameMapping: `{"type":"replace_prefix","from":"claude-code-opus-5","to":""}`,
	}).Error)

	got, err := ResolvePricingName("claude-code-opus-5")
	require.NoError(t, err)
	assert.Equal(t, "claude-code-opus-5", got)
}

func TestPricingNameMappingMigrationIsIdempotent(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	// Representative pre-feature table: the mapping column does not exist yet.
	require.NoError(t, db.Exec(`CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, model_name TEXT NOT NULL, name_rule INTEGER DEFAULT 0)`).Error)
	require.NoError(t, db.AutoMigrate(&Model{}))
	require.NoError(t, db.Create(&Model{
		ModelName:          "claude-code-opus-5",
		NameRule:           NameRuleExact,
		PricingNameMapping: `{"type":"replace_prefix","from":"claude-code-","to":"claude-"}`,
	}).Error)
	// Running the migration again must not fail or lose the stored mapping.
	require.NoError(t, db.AutoMigrate(&Model{}))

	previous := DB
	DB = db
	t.Cleanup(func() { DB = previous })

	got, err := ResolvePricingName("claude-code-opus-5")
	require.NoError(t, err)
	assert.Equal(t, "claude-opus-5", got)
}
