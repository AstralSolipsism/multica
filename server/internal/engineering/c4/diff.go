package c4

import "reflect"

type Change[T any] struct {
	Before *T `json:"before,omitempty"`
	After  *T `json:"after,omitempty"`
}

type C4ModelDiff struct {
	Views    []Change[View]    `json:"views"`
	From     Revision          `json:"from"`
	To       Revision          `json:"to"`
	Elements []Change[Element] `json:"elements"`
	Edges    []Change[Edge]    `json:"edges"`
}

func Diff(from, to C4CanvasModel) C4ModelDiff {
	return C4ModelDiff{From: from.Revision, To: to.Revision,
		Views:    changes(from.Views, to.Views, func(v View) string { return v.ID }),
		Elements: changes(from.Elements, to.Elements, func(e Element) string { return e.ID }),
		Edges:    changes(from.Edges, to.Edges, func(e Edge) [3]string { return [3]string{e.Source, e.Target, e.Label} })}
}

// Preserve source order, including parallel relationships with the same key.
func changes[T any, K comparable](before, after []T, key func(T) K) []Change[T] {
	byKey := map[K][]int{}
	for i, v := range before {
		k := key(v)
		byKey[k] = append(byKey[k], i)
	}
	seen := make([]bool, len(before))
	result := []Change[T]{}
	for i, v := range after {
		k := key(v)
		matches := byKey[k]
		if len(matches) == 0 {
			result = append(result, Change[T]{After: &after[i]})
			continue
		}
		j := matches[0]
		byKey[k] = matches[1:]
		seen[j] = true
		if !reflect.DeepEqual(before[j], v) {
			result = append(result, Change[T]{Before: &before[j], After: &after[i]})
		}
	}
	for j, matched := range seen {
		if !matched {
			result = append(result, Change[T]{Before: &before[j]})
		}
	}
	return result
}
