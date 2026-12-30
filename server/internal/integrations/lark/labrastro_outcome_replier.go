package lark

import (
	"context"
	"errors"
)

// Refusals go only to the denied sender, including for group/topic messages.
// There is deliberately no group fallback if the app cannot privately reach
// that person. Do not disclose a private agent's name or mint a binding token.
func (r *LarkOutcomeReplier) sendInvokeDenied(ctx context.Context, inst Installation, sender OpenID) error {
	if sender == "" {
		return errors.New("missing sender open_id")
	}
	creds, err := r.installationCredentials(inst)
	if err != nil {
		return err
	}
	_, err = r.client.SendTextMessage(ctx, SendTextParams{
		InstallationID: creds, OpenID: sender, Text: invokeDeniedCopy,
	})
	return err
}

const invokeDeniedCopy = "你没有权限运行这个智能体。如需使用，请联系它的所有者开通调用权限。"
