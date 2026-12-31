package model

import (
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/QuantumNous/new-api/common"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const logReadSourceUpgradeStart int64 = 1790592000 // 2026-09-01 00:00:00 UTC

type LogReadSource struct {
	ID             string   `json:"id" gorm:"type:varchar(128);primaryKey"`
	Name           string   `json:"name" gorm:"type:varchar(255)"`
	DSN            string   `json:"-" gorm:"type:text"`
	WriteStartedAt int64    `json:"write_started_at" gorm:"bigint;index"`
	WriteStoppedAt int64    `json:"write_stopped_at" gorm:"bigint;index"`
	NodeIDs        string   `json:"node_ids" gorm:"type:text"`
	DB             *gorm.DB `json:"-" gorm:"-"`
}

type logReadSourceRegistry struct {
	mu      sync.RWMutex
	ordered []string
	sources map[string]*LogReadSource
}

var logReadSources = &logReadSourceRegistry{sources: make(map[string]*LogReadSource)}

func InitLogReadSources(instanceID string) error {
	if err := DB.AutoMigrate(&LogReadSource{}); err != nil {
		return err
	}
	var sources []*LogReadSource
	if err := DB.Order("write_started_at asc, id asc").Find(&sources).Error; err != nil {
		return err
	}
	if len(sources) == 0 {
		source := &LogReadSource{
			ID:             "default",
			Name:           "Default ClickHouse",
			DSN:            common.GetEnvOrDefaultString("LOG_SQL_DSN", ""),
			WriteStartedAt: logReadSourceUpgradeStart,
			NodeIDs:        instanceID,
		}
		if err := DB.Create(source).Error; err != nil {
			return err
		}
		sources = append(sources, source)
	}
	for _, source := range sources {
		if err := attachLogReadSource(source); err != nil {
			common.SysError(common.LogText("failed to attach log read source %s: %s", source.ID, err.Error()))
		}
	}
	if instanceID != "" {
		if err := claimLogReadSource(instanceID); err != nil {
			return err
		}
	}
	return reloadLogReadSources()
}

func attachLogReadSource(source *LogReadSource) error {
	if source.DSN == "" {
		return nil
	}
	db, _, err := chooseDB("LOG_SQL_DSN", true)
	if err == nil {
		source.DB = db
	}
	return err
}

func claimLogReadSource(instanceID string) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		var sources []*LogReadSource
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Order("write_started_at asc, id asc").Find(&sources).Error; err != nil {
			return err
		}
		for _, source := range sources {
			nodeIDs := splitLogReadNodeIDs(source.NodeIDs)
			if !containsString(nodeIDs, instanceID) {
				nodeIDs = append(nodeIDs, instanceID)
			}
			if err := tx.Model(source).Update("node_ids", strings.Join(nodeIDs, ",")).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

func reloadLogReadSources() error {
	var sources []*LogReadSource
	if err := DB.Order("write_started_at asc, id asc").Find(&sources).Error; err != nil {
		return err
	}
	ordered := make([]string, 0, len(sources))
	next := make(map[string]*LogReadSource, len(sources))
	for _, source := range sources {
		ordered = append(ordered, source.ID)
		next[source.ID] = source
	}
	logReadSources.mu.Lock()
	logReadSources.ordered = ordered
	logReadSources.sources = next
	logReadSources.mu.Unlock()
	return nil
}

func GetLogReadSources() []*LogReadSource {
	logReadSources.mu.RLock()
	defer logReadSources.mu.RUnlock()
	result := make([]*LogReadSource, 0, len(logReadSources.ordered))
	for _, id := range logReadSources.ordered {
		if source := logReadSources.sources[id]; source != nil {
			copySource := *source
			copySource.DSN = ""
			result = append(result, &copySource)
		}
	}
	return result
}

func GetLogReadSource(id string) *LogReadSource {
	logReadSources.mu.RLock()
	defer logReadSources.mu.RUnlock()
	source := logReadSources.sources[id]
	if source == nil {
		return nil
	}
	copySource := *source
	return &copySource
}

func DeleteOldestLogReadSource(id string) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		var sources []*LogReadSource
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Order("write_started_at asc, id asc").Find(&sources).Error; err != nil {
			return err
		}
		if len(sources) == 0 || sources[0].ID != id {
			return fmt.Errorf("only the oldest log read source can be deleted")
		}
		if err := tx.Delete(&LogReadSource{}, "id = ?", id).Error; err != nil {
			return err
		}
		return nil
	})
}

func splitLogReadNodeIDs(value string) []string {
	if value == "" {
		return nil
	}
	parts := strings.Split(value, ",")
	result := parts[:0]
	for _, part := range parts {
		if part = strings.TrimSpace(part); part != "" {
			result = append(result, part)
		}
	}
	sort.Strings(result)
	return result
}

func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}
