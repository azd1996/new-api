package common

import (
	"strconv"
	"strings"

	"github.com/bytedance/sonic/ast"
)

const (
	treePathWildcard = "*"
	// treePathSpecialChars are gjson/sjson syntax characters. A prune path
	// containing any of them stays on the byte-based pruneObjects path.
	treePathSpecialChars = `\*?#@|()[]{}!"=<>%`
)

type treePruneRemoval struct {
	array *ast.Node
	index int
}

// isTreePrunablePath reports whether path only uses plain segments and the
// `*` wildcard, the syntax pruneObjectsOnTree resolves itself.
func isTreePrunablePath(path string) bool {
	if path == "" {
		return true
	}
	for segment := range strings.SplitSeq(path, ".") {
		if segment == treePathWildcard {
			continue
		}
		if segment == "" || strings.ContainsAny(segment, treePathSpecialChars) {
			return false
		}
	}
	return true
}

// pruneObjectsOnTree is the single-pass equivalent of running pruneObjects with
// recursive=false on every path the (possibly wildcard) path matches. The body
// is parsed lazily once, every removal is decided before anything is mutated
// (so an error leaves data untouched), and the body is re-serialized only when
// something was removed; untouched subtrees keep their original bytes.
func pruneObjectsOnTree(data []byte, path, contextJSON string, options pruneObjectsOptions) ([]byte, error) {
	root := ast.NewRaw(string(data))
	if err := root.Check(); err != nil {
		return nil, err
	}
	var segments []string
	if path != "" {
		segments = strings.Split(path, ".")
	}
	targets, err := collectTreePruneTargets(&root, segments, nil)
	if err != nil {
		return nil, err
	}

	var removals []treePruneRemoval
	for _, target := range targets {
		switch target.TypeSafe() {
		case ast.V_ARRAY:
			removals, err = planTreeArrayPrune(target, contextJSON, options, removals)
		case ast.V_OBJECT:
			// pruneObjects never drops the target object itself, but it still
			// evaluates the target's conditions, so their errors must surface.
			_, err = treeNodeMatchesPrune(target, contextJSON, options)
		}
		if err != nil {
			return nil, err
		}
	}
	if len(removals) == 0 {
		return data, nil
	}

	// Each array's removals were recorded in ascending index order, and a nested
	// array's removals sit between its parent's lower and higher indexes.
	// Unsetting in reverse keeps every recorded index and node pointer valid.
	for i := len(removals) - 1; i >= 0; i-- {
		if _, err := removals[i].array.UnsetByIndex(removals[i].index); err != nil {
			return nil, err
		}
	}
	return root.MarshalJSON()
}

func collectTreePruneTargets(node *ast.Node, segments []string, targets []*ast.Node) ([]*ast.Node, error) {
	if !node.Exists() {
		return targets, nil
	}
	if len(segments) == 0 {
		return append(targets, node), nil
	}
	segment, rest := segments[0], segments[1:]
	nodeType := node.TypeSafe()

	if segment == treePathWildcard {
		if nodeType != ast.V_ARRAY && nodeType != ast.V_OBJECT {
			return targets, nil
		}
		var collectErr error
		iterErr := node.ForEach(func(_ ast.Sequence, child *ast.Node) bool {
			targets, collectErr = collectTreePruneTargets(child, rest, targets)
			return collectErr == nil
		})
		if iterErr != nil {
			return nil, iterErr
		}
		return targets, collectErr
	}

	switch nodeType {
	case ast.V_OBJECT:
		return collectTreePruneTargets(node.Get(segment), rest, targets)
	case ast.V_ARRAY:
		index, err := strconv.Atoi(segment)
		if err != nil || index < 0 {
			return targets, nil
		}
		return collectTreePruneTargets(node.Index(index), rest, targets)
	default:
		return targets, nil
	}
}

// planTreeArrayPrune records the matching object elements of array. Nested
// arrays are walked regardless of recursive, mirroring pruneObjectsNode.
func planTreeArrayPrune(array *ast.Node, contextJSON string, options pruneObjectsOptions, removals []treePruneRemoval) ([]treePruneRemoval, error) {
	var planErr error
	iterErr := array.ForEach(func(sequence ast.Sequence, element *ast.Node) bool {
		switch element.TypeSafe() {
		case ast.V_OBJECT:
			var matched bool
			matched, planErr = treeNodeMatchesPrune(element, contextJSON, options)
			if matched {
				removals = append(removals, treePruneRemoval{array: array, index: sequence.Index})
			}
		case ast.V_ARRAY:
			removals, planErr = planTreeArrayPrune(element, contextJSON, options, removals)
		}
		return planErr == nil
	})
	if iterErr != nil {
		return nil, iterErr
	}
	return removals, planErr
}

func treeNodeMatchesPrune(node *ast.Node, contextJSON string, options pruneObjectsOptions) (bool, error) {
	raw, err := node.Raw()
	if err != nil {
		return false, err
	}
	return checkConditions([]byte(raw), contextJSON, options.conditions, options.logic)
}
