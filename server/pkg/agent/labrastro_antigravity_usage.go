package agent

// A positive aggregate without a usable breakdown is unknown, not a reported zero.
func (u *antigravityStreamUsage) reportable() bool {
	return u != nil && (*u == (antigravityStreamUsage{}) || u.tokenUsage() != (TokenUsage{}))
}

func (step *antigravityStreamStepUpdate) hasTerminalUsage() bool {
	return antigravityStepTerminal(step.State) && step.StepIndex != nil && *step.StepIndex >= 0 && step.Usage.reportable()
}

// Resumed aggregates include earlier turns. Only a fresh run may fall back
// to the result, including an explicit zero.
func (turn *antigravityTurn) currentUsage(steps map[int]TokenUsage, result *antigravityStreamUsage, resumed bool) (TokenUsage, bool) {
	for index := range steps {
		if turn.start != nil && index < *turn.start {
			delete(steps, index)
		}
	}
	usage, ok := sumAntigravityStepUsage(steps)
	if !ok && !resumed && result != nil {
		return result.tokenUsage(), true
	}
	return usage, ok
}
