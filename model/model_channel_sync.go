package model

import (
	"slices"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"

	"github.com/samber/lo"
	"gorm.io/gorm/clause"
)

// ModelSyncTargets selects the channels that receive a model name during a
// channel sync. Channel tags and channel types are combined with AND; explicit
// channel IDs are always included in addition (union).
type ModelSyncTargets struct {
	ChannelTags  []string `json:"channel_tags,omitempty"`
	ChannelTypes []int    `json:"channel_types,omitempty"`
	ChannelIDs   []int    `json:"channel_ids,omitempty"`
}

// ModelSyncFailure reports a channel that could not be updated.
type ModelSyncFailure struct {
	ChannelID int    `json:"channel_id"`
	Error     string `json:"error"`
}

// ModelSyncResult summarizes a model-to-channels sync.
type ModelSyncResult struct {
	TargetChannelIDs  []int              `json:"target_channel_ids"`
	AddedChannelIDs   []int              `json:"added_channel_ids"`
	SkippedChannelIDs []int              `json:"skipped_channel_ids"`
	Failed            []ModelSyncFailure `json:"failed,omitempty"`
}

// NormalizeModelSyncTargets trims, deduplicates and sorts sync target values.
func NormalizeModelSyncTargets(targets ModelSyncTargets) ModelSyncTargets {
	return ModelSyncTargets{
		ChannelTags:  normalizeLookupValues(targets.ChannelTags),
		ChannelTypes: normalizeIntTargets(targets.ChannelTypes),
		ChannelIDs:   normalizeIntTargets(targets.ChannelIDs),
	}
}

func normalizeIntTargets(values []int) []int {
	seen := make(map[int]struct{}, len(values))
	unique := make([]int, 0, len(values))
	for _, value := range values {
		if value <= 0 {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		unique = append(unique, value)
	}
	slices.Sort(unique)
	return unique
}

// ValidateModelSyncTargets checks that every requested target matches at least
// one channel. Validation errors are web console messages.
func ValidateModelSyncTargets(targets ModelSyncTargets) error {
	normalized := NormalizeModelSyncTargets(targets)
	if len(normalized.ChannelTags) == 0 && len(normalized.ChannelTypes) == 0 && len(normalized.ChannelIDs) == 0 {
		return common.NewMessage("Select at least one sync target")
	}
	if len(normalized.ChannelIDs) > 0 {
		var found []int
		if err := DB.Model(&Channel{}).Where("id IN ?", normalized.ChannelIDs).Distinct().Pluck("id", &found).Error; err != nil {
			return err
		}
		if missing := missingInts(normalized.ChannelIDs, found); len(missing) > 0 {
			return common.NewMessage("Channel not found: {{ids}}", map[string]any{"ids": intsLabel(missing)})
		}
	}
	if len(normalized.ChannelTags) > 0 {
		var found []string
		if err := DB.Model(&Channel{}).Where("tag IN ?", normalized.ChannelTags).Distinct().Pluck("tag", &found).Error; err != nil {
			return err
		}
		if missing := missingStrings(normalized.ChannelTags, found); len(missing) > 0 {
			return common.NewMessage("Channel tag not found: {{tags}}", map[string]any{"tags": strings.Join(missing, ", ")})
		}
	}
	if len(normalized.ChannelTypes) > 0 {
		var found []int
		if err := DB.Model(&Channel{}).Where("type IN ?", normalized.ChannelTypes).Distinct().Pluck("type", &found).Error; err != nil {
			return err
		}
		if missing := missingInts(normalized.ChannelTypes, found); len(missing) > 0 {
			return common.NewMessage("Channel type has no channels: {{types}}", map[string]any{"types": intsLabel(missing)})
		}
	}
	return nil
}

func missingInts(requested, found []int) []int {
	existing := make(map[int]struct{}, len(found))
	for _, value := range found {
		existing[value] = struct{}{}
	}
	missing := make([]int, 0)
	for _, value := range requested {
		if _, ok := existing[value]; !ok {
			missing = append(missing, value)
		}
	}
	return missing
}

func missingStrings(requested, found []string) []string {
	existing := make(map[string]struct{}, len(found))
	for _, value := range found {
		existing[value] = struct{}{}
	}
	missing := make([]string, 0)
	for _, value := range requested {
		if _, ok := existing[value]; !ok {
			missing = append(missing, value)
		}
	}
	return missing
}

func intsLabel(values []int) string {
	labels := make([]string, len(values))
	for i, value := range values {
		labels[i] = strconv.Itoa(value)
	}
	return strings.Join(labels, ", ")
}

func resolveModelSyncChannels(targets ModelSyncTargets) ([]*Channel, error) {
	normalized := NormalizeModelSyncTargets(targets)
	conditions := make([]string, 0, 2)
	args := make([]any, 0, 4)
	switch {
	case len(normalized.ChannelTags) > 0 && len(normalized.ChannelTypes) > 0:
		conditions = append(conditions, "(tag IN ? AND type IN ?)")
		args = append(args, normalized.ChannelTags, normalized.ChannelTypes)
	case len(normalized.ChannelTags) > 0:
		conditions = append(conditions, "tag IN ?")
		args = append(args, normalized.ChannelTags)
	case len(normalized.ChannelTypes) > 0:
		conditions = append(conditions, "type IN ?")
		args = append(args, normalized.ChannelTypes)
	}
	if len(normalized.ChannelIDs) > 0 {
		conditions = append(conditions, "id IN ?")
		args = append(args, normalized.ChannelIDs)
	}
	var channels []*Channel
	err := DB.Model(&Channel{}).
		Select("id", "name", "models", "status", commonGroupCol, "priority", "weight", "tag").
		Where(strings.Join(conditions, " OR "), args...).
		Order("id").
		Find(&channels).Error
	return channels, err
}

// SyncModelToChannels appends modelName to every channel selected by targets.
// Existing names are skipped, manual channel models are preserved, and each
// channel is updated in its own transaction so one failure does not block the
// others.
func SyncModelToChannels(modelName string, targets ModelSyncTargets) (*ModelSyncResult, error) {
	modelName = strings.TrimSpace(modelName)
	if modelName == "" {
		return nil, common.NewMessage("Model name cannot be empty")
	}
	if err := ValidateModelSyncTargets(targets); err != nil {
		return nil, err
	}
	channels, err := resolveModelSyncChannels(targets)
	if err != nil {
		return nil, err
	}
	if len(channels) == 0 {
		return nil, common.NewMessage("No channels match the selected sync targets")
	}
	result := &ModelSyncResult{
		TargetChannelIDs:  make([]int, 0, len(channels)),
		AddedChannelIDs:   []int{},
		SkippedChannelIDs: []int{},
	}
	for _, channel := range channels {
		result.TargetChannelIDs = append(result.TargetChannelIDs, channel.Id)
		added, err := addModelToChannel(modelName, channel.Id)
		if err != nil {
			result.Failed = append(result.Failed, ModelSyncFailure{ChannelID: channel.Id, Error: err.Error()})
			common.SysLog(common.LogText("sync model %s to channel %d failed: %s", modelName, channel.Id, err.Error()))
			continue
		}
		if added {
			result.AddedChannelIDs = append(result.AddedChannelIDs, channel.Id)
		} else {
			result.SkippedChannelIDs = append(result.SkippedChannelIDs, channel.Id)
		}
	}
	if len(result.AddedChannelIDs) > 0 {
		InitChannelCache()
	}
	return result, nil
}

func addModelToChannel(modelName string, channelID int) (bool, error) {
	tx := DB.Begin()
	if tx.Error != nil {
		return false, tx.Error
	}
	var channel Channel
	err := lockForUpdate(tx).
		Select("id", "name", "models", "status", commonGroupCol, "priority", "weight", "tag").
		Where("id = ?", channelID).
		First(&channel).Error
	if err != nil {
		tx.Rollback()
		return false, err
	}
	models := channel.GetModels()
	if slices.ContainsFunc(models, func(name string) bool {
		return strings.TrimSpace(name) == modelName
	}) {
		tx.Rollback()
		return false, nil
	}
	channel.Models = strings.Join(append(models, modelName), ",")
	if err := tx.Model(&Channel{}).Where("id = ?", channel.Id).Update("models", channel.Models).Error; err != nil {
		tx.Rollback()
		return false, err
	}
	groups := channel.GetGroups()
	abilitySet := make(map[string]struct{}, len(groups))
	abilities := make([]Ability, 0, len(groups))
	for _, group := range groups {
		key := group + "|" + modelName
		if _, exists := abilitySet[key]; exists {
			continue
		}
		abilitySet[key] = struct{}{}
		abilities = append(abilities, Ability{
			Group:     group,
			Model:     modelName,
			ChannelId: channel.Id,
			Enabled:   channel.Status == common.ChannelStatusEnabled,
			Priority:  channel.Priority,
			Weight:    uint(channel.GetWeight()),
			Tag:       channel.Tag,
		})
	}
	for _, chunk := range lo.Chunk(abilities, 50) {
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&chunk).Error; err != nil {
			tx.Rollback()
			return false, err
		}
	}
	if err := tx.Commit().Error; err != nil {
		return false, err
	}
	return true, nil
}
