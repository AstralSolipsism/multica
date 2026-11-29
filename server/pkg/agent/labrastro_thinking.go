package agent

import (
	"slices"
)

// ThinkingLevelAdapt selects adaptive reasoning rather than a CLI-native level.
// The leading underscore is reserved: isValidDynamicThinkingValue rejects
// symbol-prefixed tokens, so this cannot collide with CLI levels or saved values.
const ThinkingLevelAdapt = "_adapt"

// AdaptThinkingCandidates preserves the catalog's order and metadata, excluding
// automatic and disabled reasoning modes. Adapt requires at least two candidates;
// callers must check the returned length before offering or enabling it.
func AdaptThinkingCandidates(levels []ThinkingLevel) []ThinkingLevel {
	candidates := make([]ThinkingLevel, 0, len(levels))
	for _, level := range levels {
		switch level.Value {
		case "auto", "off", "none", "disabled":
			continue
		}
		candidates = append(candidates, level)
	}
	return candidates
}

// ModelAdaptThinkingCandidates returns only levels the selected model and the
// installed CLI both support. An unknown default must not borrow another model's
// capabilities (in particular OpenCode's union used for fixed-level validation).
func ModelAdaptThinkingCandidates(catalog Catalog, provider, model string) []ThinkingLevel {
	if !catalog.Verified() || !ThinkingControlSupported(provider) || (model == "" && ThinkingRequiresExplicitModel(provider)) {
		return nil
	}
	target := modelIDForCapabilityLookup(provider, model)
	for _, m := range catalog.Models {
		if (target == "" && !m.Default) || (target != "" && modelIDForCapabilityLookup(provider, m.ID) != target) {
			continue
		}
		if m.Thinking == nil {
			return nil
		}
		var levels []ThinkingLevel
		for _, level := range AdaptThinkingCandidates(m.Thinking.SupportedLevels) {
			// Discovery is external input too: never admit the reserved mode or
			// a token that cannot be safely delivered to the runtime.
			if !isValidDynamicThinkingValue(level.Value) || (catalog.CLIThinkingLevels != nil && !slices.Contains(catalog.CLIThinkingLevels, level.Value)) {
				continue
			}
			if !slices.ContainsFunc(levels, func(l ThinkingLevel) bool { return l.Value == level.Value }) {
				levels = append(levels, level)
			}
		}
		return levels
	}
	return nil
}
