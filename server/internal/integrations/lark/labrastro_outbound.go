package lark

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
)

// sendChatReply combines the upstream delivery lease with verified native
// mentions.
func (p *Patcher) sendChatReply(ctx context.Context, creds InstallationCredentials, binding ChatSessionBinding, botOpenID string, workspaceID pgtype.UUID, payload any) error {
	content := chatDoneContent(payload)
	literal := strings.ContainsAny(content, "<&")
	mentions := p.replyMentionIDs(ctx, creds, binding, botOpenID)
	if topicSendWithoutTrigger(binding) {
		p.cfg.Logger.Warn("lark: no trigger for a topic-isolated session; skipping reply rather than posting it to the parent group",
			"chat_session_id", uuidString(binding.ChatSessionID),
			"channel_chat_id", binding.ChannelChatID)
		return nil
	}
	target := threadReplyTarget(binding)
	// Own the complete reply before any external write. The background file
	// worker inherits this lease; duplicate events cannot repeat the text while
	// waiting for the files or after the provider's UUID window has expired.
	handedOff := false
	if p.objects != nil && p.media != nil && chatDoneMessageID(payload) != "" {
		taskID, err := util.ParseUUID(chatDoneTaskID(payload))
		if err != nil || !taskID.Valid {
			return errors.New("lark reply missing task identity")
		}
		var finish func()
		var acquired bool
		ctx, finish, acquired = p.claimMediaDelivery(ctx, taskID, binding)
		if !acquired {
			return nil
		}
		defer func() {
			if !handedOff {
				finish()
			}
		}()
		ctx = context.WithValue(ctx, mediaWorkspaceContextKey{}, workspaceID)
		if !p.markMediaSending(ctx) {
			p.tellUser(ctx, creds, binding, target, mediaSendUnknownText)
			return nil
		}
		if _, err := p.currentMediaCredentials(ctx, creds, binding, workspaceID); err != nil {
			return err
		}
	}
	if content == "" {
		// Nothing to say, but there may be something to show. The
		// delivery path no-ops on its own when the reply carried no
		// files, so this costs one lookup and never a stray message.
		handedOff = p.deliverAttachmentsAsync(ctx, creds, binding, target, workspaceID, payload)
		return nil
	}
	if !literal {
		content = p.linkReplyReferences(ctx, workspaceID, content)
	}
	// A plain answer with bound images also needs an updatable card. The
	// bounded metadata probe does not read bytes or wait for an upload.
	markdown := !literal && (containsMarkdown(content) || p.replyNeedsMediaCard(ctx, workspaceID, payload))
	markdownBody, textBody := content, content
	for i := len(mentions) - 1; i >= 0; i-- {
		markdownBody = prependMarkdownMention(mentions[i], markdownBody)
		textBody = prependTextMention(mentions[i], textBody)
	}

	// used records the target the send actually went out on. The whole
	// point of sendWithReplyFallback is that it may retry without
	// threading, and files must land in the same conversation the answer
	// landed in — not in the topic the answer was bounced out of.
	var used ReplyTarget
	var cardID string
	// cardRefused flips once Lark has explicitly refused the card. From then
	// on the reply goes out as plain text, including a chat-level retry.
	var cardRefused bool
	deliver := func(t ReplyTarget) error {
		if _, owned := ctx.Value(mediaDeliveryContextKey{}).(*mediaDeliveryOwner); owned {
			// Metadata lookup and reply fallback can outlive a revocation or
			// takeover. Re-prove authority immediately before each send.
			current, err := p.currentMediaCredentials(ctx, creds, binding, workspaceID)
			if err != nil {
				return err
			}
			creds = current
		}
		used = t
		if literal {
			_, err := p.client.SendTextMessage(ctx, SendTextParams{
				InstallationID: creds, ChatID: outboundChatID(binding), Text: content,
				Literal: true, VerifiedMentions: mentions, ReplyTarget: t,
			})
			return err
		}
		if markdown && !cardRefused {
			var err error
			cardID, err = p.client.SendMarkdownCard(ctx, SendMarkdownCardParams{
				InstallationID: creds,
				ChatID:         outboundChatID(binding),
				Markdown:       markdownBody,
				ReplyTarget:    t,
			})
			return err
		}
		_, err := p.client.SendTextMessage(ctx, SendTextParams{
			InstallationID: creds,
			ChatID:         outboundChatID(binding),
			Text:           textBody,
			ReplyTarget:    t,
		})
		return err
	}
	// A card Lark refused for its content (too many tables, over 30 KB, ...)
	// would otherwise vanish with only a server log line. Resend the same
	// answer once as plain text. Only an explicit refusal qualifies: a lost
	// response may already have delivered the card.
	send := func(t ReplyTarget) error {
		err := deliver(t)
		if err == nil || !markdown || cardRefused || !cardContentRefused(err) {
			return err
		}
		cardRefused = true
		p.cfg.Logger.Warn("lark: markdown card refused; resending the reply as plain text",
			"chat_session_id", uuidString(binding.ChatSessionID), "error", err)
		if textErr := deliver(t); textErr != nil {
			return fmt.Errorf("plain-text resend after refused card (%v): %w", err, textErr)
		}
		return nil
	}
	op := "send text message"
	if markdown {
		op = "send markdown card"
	}
	if err := sendWithReplyFallback(p.cfg.Logger, op, target, send); err != nil {
		return err
	}
	// Without a card, images take the standalone path in outbound_media.go.
	if markdown && !cardRefused && p.objects != nil && p.media != nil {
		if cardID == "" {
			return errors.New("lark reply card identity unconfirmed")
		}
		ctx = context.WithValue(ctx, mediaReplyCardContextKey{}, &mediaReplyCard{
			messageID: cardID, markdown: markdownBody,
		})
	}

	// The answer is out; the files are the second hop. Spawned rather
	// than awaited because this runs on the synchronous publish
	// goroutine — see outbound_media.go for why the answer must never
	// wait behind an upload. Best-effort by construction: the reply is
	// already delivered, so nothing here can fail the reply.
	handedOff = p.deliverAttachmentsAsync(ctx, creds, binding, used, workspaceID, payload)
	return nil
}
