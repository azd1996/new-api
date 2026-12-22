package controller

import (
	"net/http"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"github.com/gin-gonic/gin"
)

type overrideTemplateOption struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// GetOverrideTemplateOptions returns the names of the shared parameter-override,
// retry-override and request-key-rename templates, so the channel editor can offer them in a
// multi-select. Only names/descriptions are exposed (not the rule content),
// and it is reachable by channel admins (unlike the root-only option API where
// the templates are edited).
func GetOverrideTemplateOptions(c *gin.Context) {
	setting := operation_setting.GetOverrideTemplateSetting()
	toOptions := func(items []operation_setting.OverrideTemplateItem) []overrideTemplateOption {
		out := make([]overrideTemplateOption, 0, len(items))
		for _, item := range items {
			name := strings.TrimSpace(item.Name)
			if name == "" {
				continue
			}
			out = append(out, overrideTemplateOption{Name: name, Description: item.Description})
		}
		return out
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data": gin.H{
			"param":              toOptions(setting.ParamTemplates),
			"retry":              toOptions(setting.RetryTemplates),
			"request_key_rename": toOptions(setting.RequestKeyRenameTemplates),
		},
	})
}

type overrideTemplateChannelRef struct {
	ID     int    `json:"id"`
	Name   string `json:"name"`
	Status int    `json:"status"`
}

// GetOverrideTemplateUsage lists channels that reference a template in saved settings.
func GetOverrideTemplateUsage(c *gin.Context) {
	name := strings.TrimSpace(c.Query("name"))
	if name == "" {
		common.ApiErrorT(c, "Template name is required")
		return
	}

	var references func(dto.ChannelSettings) []string
	switch c.Query("kind") {
	case "param":
		references = func(s dto.ChannelSettings) []string { return s.ParamOverrideTemplateRefs }
	case "retry":
		references = func(s dto.ChannelSettings) []string { return s.RetryOverrideTemplateRefs }
	case "rename":
		references = func(s dto.ChannelSettings) []string { return s.RequestKeyRenameTemplateRefs }
	default:
		common.ApiErrorT(c, "Invalid override template type")
		return
	}

	var channels []model.Channel
	if err := model.DB.WithContext(c.Request.Context()).Select("id", "name", "status", "setting").Order("id").Find(&channels).Error; err != nil {
		common.ApiError(c, err)
		return
	}
	usage := make([]overrideTemplateChannelRef, 0)
	for _, channel := range channels {
		if channel.Setting == nil || *channel.Setting == "" {
			continue
		}
		// Channel.GetSetting may repair malformed settings by writing to the database.
		var setting dto.ChannelSettings
		if err := common.UnmarshalJsonStr(*channel.Setting, &setting); err != nil {
			continue
		}
		if slices.ContainsFunc(references(setting), func(ref string) bool { return strings.TrimSpace(ref) == name }) {
			usage = append(usage, overrideTemplateChannelRef{ID: channel.Id, Name: channel.Name, Status: channel.Status})
		}
	}
	common.ApiSuccess(c, usage)
}
