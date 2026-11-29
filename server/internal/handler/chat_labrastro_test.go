package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

// The client refills the newest page through its previous oldest row before
// following this cursor. New turns must not change what that cursor returns.
func TestListChatMessagesPage_SavedCursorSurvivesNewTurns(t *testing.T) {
	agentID := createHandlerTestAgent(t, "ChatStableHistoryAgent", []byte("[]"))
	sessionID := createHandlerTestChatSession(t, agentID)
	insert := func(content string, at time.Time) string {
		return dbfx.Insert(t, "chat_message", testutil.Cols{
			"chat_session_id": sessionID, "role": "assistant", "content": content, "created_at": at,
		})
	}
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	oldestID := insert("oldest", base)
	boundaryID := insert("boundary", base.Add(time.Second))
	insert("latest", base.Add(2*time.Second))
	latest := fetchChatMessagesPageForTest(t, sessionID, url.Values{"limit": {"2"}})
	if latest.NextCursor == nil || latest.NextCursor.ID != boundaryID {
		t.Fatalf("unexpected original boundary: %#v", latest.NextCursor)
	}
	insert("new turn", base.Add(3*time.Second))
	refreshed := fetchChatMessagesPageForTest(t, sessionID, url.Values{"limit": {"2"}})
	if len(refreshed.Messages) != 2 || refreshed.Messages[1].Content != "new turn" {
		t.Fatalf("newest page did not advance: %#v", refreshed.Messages)
	}
	older := fetchChatMessagesPageForTest(t, sessionID, url.Values{
		"limit": {"2"}, "before_created_at": {latest.NextCursor.CreatedAt}, "before_id": {latest.NextCursor.ID},
	})
	if len(older.Messages) != 1 || older.Messages[0].ID != oldestID || older.HasMore {
		t.Fatalf("saved cursor changed after append: %#v", older)
	}
}

// TestSendChatMessage_LinksAttachments verifies that attachments uploaded
// against a chat_session (chat_message_id NULL) are back-filled with the
// message_id when SendChatMessage receives the matching attachment_ids.
func TestSendChatMessage_LinksAttachmentsOnReplay(t *testing.T) {
	origStorage := testHandler.Storage
	testHandler.Storage = &mockStorage{}
	defer func() { testHandler.Storage = origStorage }()

	agentID := createHandlerTestAgent(t, "ChatSendAttachAgent", []byte("[]"))
	sessionID := createHandlerTestChatSession(t, agentID)

	// 1. Upload a file against the chat session.
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreateFormFile("file", "send-link.png")
	part.Write([]byte("\x89PNG\r\n\x1a\nbytes"))
	writer.WriteField("chat_session_id", sessionID)
	writer.Close()

	uploadReq := httptest.NewRequest("POST", "/api/upload-file", &body)
	uploadReq.Header.Set("Content-Type", writer.FormDataContentType())
	uploadReq.Header.Set("X-User-ID", testUserID)
	uploadReq.Header.Set("X-Workspace-ID", testWorkspaceID)

	uploadW := httptest.NewRecorder()
	testHandler.UploadFile(uploadW, uploadReq)
	if uploadW.Code != http.StatusOK {
		t.Fatalf("upload precondition: %d %s", uploadW.Code, uploadW.Body.String())
	}
	var uploadResp AttachmentResponse
	if err := json.Unmarshal(uploadW.Body.Bytes(), &uploadResp); err != nil {
		t.Fatalf("decode upload: %v", err)
	}
	attachmentID := uploadResp.ID
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM attachment WHERE id = $1`, attachmentID)
	})

	// 2. Send a chat message that references the attachment.
	submissionID := uuidToString(dbid.NewV7())
	sendReq := newRequest("POST", "/api/chat-sessions/"+sessionID+"/messages", map[string]any{
		"content":        "look at this ![](" + uploadResp.URL + ")",
		"attachment_ids": []string{attachmentID},
		"submission_id":  submissionID,
	})
	sendReq = withURLParam(sendReq, "sessionId", sessionID)
	sendReq = withChatTestWorkspaceCtx(t, sendReq)
	sendW := httptest.NewRecorder()
	testHandler.SendChatMessage(sendW, sendReq)
	if sendW.Code != http.StatusCreated {
		t.Fatalf("SendChatMessage: expected 201, got %d: %s", sendW.Code, sendW.Body.String())
	}

	var sendResp SendChatMessageResponse
	if err := json.Unmarshal(sendW.Body.Bytes(), &sendResp); err != nil {
		t.Fatalf("decode send: %v", err)
	}
	if sendResp.MessageID == "" {
		t.Fatal("expected non-empty message_id in send response")
	}
	if sendResp.TaskID == "" {
		t.Fatal("expected non-empty task_id in send response")
	}

	// A retry must retain the original binding even though the attachment is
	// no longer unbound and cannot be linked to a second message.
	replayReq := newRequest("POST", "/api/chat/sessions/"+sessionID+"/messages", map[string]any{
		"content":        "look at this ![](" + uploadResp.URL + ")",
		"attachment_ids": []string{attachmentID, attachmentID},
		"submission_id":  submissionID,
	})
	replayReq = withChatTestWorkspaceCtx(t, withURLParam(replayReq, "sessionId", sessionID))
	var replay SendChatMessageResponse
	testutil.Call(t, testHandler.SendChatMessage, replayReq).Want(http.StatusCreated).JSON(&replay)
	if replay.MessageID != sendResp.MessageID || replay.TaskID != sendResp.TaskID || len(replay.AttachmentIDs) != 1 || replay.AttachmentIDs[0] != attachmentID {
		t.Fatalf("replay lost the receipt or attachment binding: %+v", replay)
	}
	replayReq = newRequest("POST", "/api/chat/sessions/"+sessionID+"/messages", map[string]any{
		"content":       "look at this ![](" + uploadResp.URL + ")",
		"submission_id": submissionID,
	})
	replayReq = withChatTestWorkspaceCtx(t, withURLParam(replayReq, "sessionId", sessionID))
	testutil.Call(t, testHandler.SendChatMessage, replayReq).Want(http.StatusConflict)

	var messageTaskID string
	if err := testPool.QueryRow(
		context.Background(),
		`SELECT COALESCE(task_id::text, '') FROM chat_message WHERE id = $1`,
		sendResp.MessageID,
	).Scan(&messageTaskID); err != nil {
		t.Fatalf("query chat message task id: %v", err)
	}
	if messageTaskID != sendResp.TaskID {
		t.Fatalf("chat message task_id mismatch: want %s, got %s", sendResp.TaskID, messageTaskID)
	}

	// 3. Verify the attachment row now points at the new message.
	var dbMessageID *string
	if err := testPool.QueryRow(
		context.Background(),
		`SELECT chat_message_id::text FROM attachment WHERE id = $1`,
		attachmentID,
	).Scan(&dbMessageID); err != nil {
		t.Fatalf("query attachment: %v", err)
	}
	if dbMessageID == nil {
		t.Fatal("chat_message_id is still NULL after send")
	}
	if *dbMessageID != sendResp.MessageID {
		t.Fatalf("chat_message_id mismatch: want %s, got %s", sendResp.MessageID, *dbMessageID)
	}
}
