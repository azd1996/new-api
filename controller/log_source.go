package controller

import (
	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
)

func GetLogReadSources(c *gin.Context) {
	sources := model.GetLogReadSources()
	items := make([]gin.H, 0, len(sources))
	for _, source := range sources {
		items = append(items, gin.H{
			"id":               source.ID,
			"name":             source.Name,
			"write_started_at": source.WriteStartedAt,
			"write_stopped_at": source.WriteStoppedAt,
			"node_ids":         source.NodeIDs,
		})
	}
	common.ApiSuccess(c, items)
}

func DeleteLogReadSource(c *gin.Context) {
	id := c.Param("id")
	if err := model.DeleteOldestLogReadSource(id); err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, nil)
}
