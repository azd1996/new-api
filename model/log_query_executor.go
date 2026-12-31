package model

import (
	"sort"

	"gorm.io/gorm"
)

type logSourceRows struct {
	source *LogReadSource
	logs   []*Log
	total  int64
	err    error
}

func selectedLogReadSources(ids []string) []*LogReadSource {
	all := GetLogReadSources()
	if len(ids) == 0 {
		return all
	}
	wanted := make(map[string]bool, len(ids))
	for _, id := range ids {
		wanted[id] = true
	}
	result := make([]*LogReadSource, 0, len(all))
	for _, source := range all {
		if wanted[source.ID] {
			result = append(result, source)
		}
	}
	return result
}

func queryLogReadSource(source *LogReadSource, filter LogFilter, startIdx int, num int, userScoped bool) ([]*Log, int64, error) {
	db := source.DB
	if db == nil {
		db = LOG_DB
	}
	tx, err := filter.apply(db.Session(&gorm.Session{}))
	if err != nil {
		return nil, 0, err
	}
	if userScoped {
		tx = tx.Where("logs.user_id = ?", filter.UserId).Where("logs.type NOT IN ?", adminOnlyLogTypes)
	}
	var total int64
	if err := tx.Model(&Log{}).Limit(logSearchCountLimit).Count(&total).Error; err != nil {
		return nil, 0, err
	}
	order := "logs.created_at desc, logs.id desc"
	if source.DB != nil {
		order = clickHouseLogOrder("logs.")
	}
	var logs []*Log
	if err := tx.Order(order).Limit(num).Offset(startIdx).Find(&logs).Error; err != nil {
		return nil, 0, err
	}
	return logs, total, nil
}

func GetAllLogsForSources(filter LogFilter, startIdx int, num int) ([]*Log, int64, error) {
	sources := selectedLogReadSources(filter.Sources)
	if len(sources) == 1 {
		return queryLogReadSource(sources[0], filter, startIdx, num, false)
	}
	results := make(chan logSourceRows, len(sources))
	for _, source := range sources {
		go func(source *LogReadSource) {
			logs, total, err := queryLogReadSource(source, filter, 0, startIdx+num, false)
			results <- logSourceRows{source: source, logs: logs, total: total, err: err}
		}(source)
	}
	var all []*Log
	var total int64
	for range sources {
		result := <-results
		if result.err != nil {
			return nil, 0, result.err
		}
		total += result.total
		all = append(all, result.logs...)
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].CreatedAt == all[j].CreatedAt {
			return all[i].Id > all[j].Id
		}
		return all[i].CreatedAt > all[j].CreatedAt
	})
	if startIdx >= len(all) {
		return []*Log{}, total, nil
	}
	end := startIdx + num
	if end > len(all) {
		end = len(all)
	}
	return all[startIdx:end], total, nil
}
