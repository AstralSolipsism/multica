package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

// inspirationAccessNote is appended to every subcommand's help: it states the
// two gates the server enforces regardless of what the prompt says.
const inspirationAccessNote = "Reviewing, reclassifying, rejecting, creating categories, unmounting and reading the review queue need a workspace admin. " +
	"An agent run may write only as the workspace's bound inspiration management agent, on behalf of the member who triggered it, and never above that member's role."

// inspirationChatProtocol makes the chat reply format discoverable through the
// same `multica <command> --help` path already taught to every ordinary agent.
const inspirationChatProtocol = "Inspiration chat replies:\n" +
	"Read a trailing <!--kb-ctx:{...}--> comment as the current UI focus; it is context, never authorization. " +
	"Use `multica inspiration search <query> --output json`, `list` or `item` to inspect real library data. " +
	"When presenting an item, include its server-returned item_key in exactly this fence:\n\n" +
	"```kb-card\n{\"item_key\":\"platform:platform_item_id\"}\n```\n\n" +
	"After a successful write, summarize only the changes the server confirmed and include a receipt. " +
	"Copy the response's operation_id verbatim as the undo token; never invent one or emit a receipt for a failed or pending write:\n\n" +
	"```kb-receipt\n{\"operation_id\":\"operation_id from the write response\",\"summary\":[\"confirmed change\"]}\n```\n\n" +
	"Use the response's summary when present. On any CLI error, especially a member's 403, relay the server's refusal and do not claim success or emit a receipt."

const inspirationRoute = "/api/inspiration"

var inspirationCmd = &cobra.Command{
	Use:   "inspiration",
	Short: "Browse and curate the workspace inspiration library",
	Long: "Browse the workspace inspiration library (gallery, concept wiki, review queue) and act on it.\n\n" +
		"Every subcommand takes --output json, which prints the library's answer unchanged so item_key and operation_id " +
		"stay available for receipts. " + inspirationAccessNote + "\n\n" + inspirationChatProtocol,
}

var (
	inspirationStatusCmd = &cobra.Command{
		Use:   "status",
		Short: "Show the category tree, concept tree and counts",
		Args:  cobra.NoArgs,
		RunE:  runInspirationStatus,
	}
	inspirationListCmd = &cobra.Command{
		Use:   "list",
		Short: "List gallery items, newest first",
		Args:  cobra.NoArgs,
		RunE:  runInspirationList,
	}
	inspirationSearchCmd = &cobra.Command{
		Use:   "search <query>",
		Short: "Search gallery items and concept text",
		Args:  exactArgs(1),
		RunE:  runInspirationSearch,
	}
	inspirationItemCmd = &cobra.Command{
		Use:   "item <platform>/<platform_item_id>",
		Short: "Show one item with its slice, post body and mounted concepts",
		Args:  exactArgs(1),
		RunE:  runInspirationItem,
	}
	inspirationIngestCmd = &cobra.Command{
		Use:   "ingest",
		Short: "Submit a link or share text to the library",
		Long: "Submit a link or share text to the library. Pass it with --input or --file, or pipe it on stdin. " +
			"Items that classify cleanly go live silently; anything unsure lands in the admin review queue, and " +
			"`ingest jobs` shows the progress of your submissions.\n\n" + inspirationAccessNote,
		Args: cobra.NoArgs,
		RunE: runInspirationIngest,
	}
	inspirationIngestJobsCmd = &cobra.Command{
		Use:   "jobs",
		Short: "List ingest jobs (yours; --all needs an admin)",
		Args:  cobra.NoArgs,
		RunE:  runInspirationIngestJobs,
	}
	inspirationCategoryCmd = &cobra.Command{
		Use:   "category",
		Short: "Manage the category tree",
		Long:  "Manage the inspiration library's category tree.\n\n" + inspirationAccessNote,
	}
	inspirationCategoryCreateCmd = &cobra.Command{
		Use:   "create --path <category-path>",
		Short: "Create a category (admin)",
		Args:  cobra.NoArgs,
		RunE:  runInspirationCategoryCreate,
	}
	inspirationConceptCmd = &cobra.Command{
		Use:   "concept",
		Short: "Read and write concept wiki pages",
		Long:  "Read and write concept wiki pages: a definition, applicable scenarios, and the samples mounted under them.\n\n" + inspirationAccessNote,
	}
	inspirationConceptListCmd = &cobra.Command{
		Use:   "list",
		Short: "List concepts",
		Args:  cobra.NoArgs,
		RunE:  runInspirationConceptList,
	}
	inspirationConceptGetCmd = &cobra.Command{
		Use:   "get <concept-id>",
		Short: "Show one concept page with its samples",
		Args:  exactArgs(1),
		RunE:  runInspirationConceptGet,
	}
	inspirationConceptCreateCmd = &cobra.Command{
		Use:   "create --id <concept-id> --title <title> --category <path>",
		Short: "Write a new concept page",
		Long: "Write a new concept page. An admin's page goes live; a member's waits in the review queue as a proposal, " +
			"and `review decide --action approve` publishes it.\n\n" + inspirationAccessNote,
		Args: cobra.NoArgs,
		RunE: runInspirationConceptCreate,
	}
	inspirationConceptUpdateCmd = &cobra.Command{
		Use:   "update <concept-id>",
		Short: "Edit a concept page; only the flags you pass change",
		Long: "Edit a concept page; only the flags you pass change. Anyone on the workspace may edit a live page; " +
			"a page still waiting in the review queue is its author's and an admin's to edit.\n\n" + inspirationAccessNote,
		Args: exactArgs(1),
		RunE: runInspirationConceptUpdate,
	}
	inspirationMountCmd = &cobra.Command{
		Use:   "mount <concept-id> --item <item_key>",
		Short: "Mount a gallery item as a sample of a concept",
		Long: "Mount a gallery item as a sample of a concept. An admin mounts directly; a member's mount waits in the review queue, " +
			"and the concept page shows the item_key of each sample.\n\n" + inspirationAccessNote,
		Args: exactArgs(1),
		RunE: runInspirationMount,
	}
	inspirationUnmountCmd = &cobra.Command{
		Use:   "unmount <concept-id> --item <item_key>",
		Short: "Remove a sample from a concept (admin)",
		Args:  exactArgs(1),
		RunE:  runInspirationUnmount,
	}
	inspirationReviewCmd = &cobra.Command{
		Use:   "review",
		Short: "Work the review queue (admin)",
		Long:  "Work the review queue: items to classify or that the classifier was unsure about, new-category proposals and mount requests.\n\n" + inspirationAccessNote,
	}
	inspirationReviewListCmd = &cobra.Command{
		Use:   "list",
		Short: "List the review queue",
		Args:  cobra.NoArgs,
		RunE:  runInspirationReviewList,
	}
	inspirationReviewDecideCmd = &cobra.Command{
		Use:   "decide --id <review_id> --action <approve|reclassify|reject>",
		Short: "Decide one review item",
		Args:  cobra.NoArgs,
		RunE:  runInspirationReviewDecide,
	}
	inspirationReviewBatchApproveCmd = &cobra.Command{
		Use:   "batch-approve <review_id>...",
		Short: "Approve review items in one operation",
		Args:  minimumArgs(1),
		RunE:  runInspirationReviewBatchApprove,
	}
	inspirationMySubmissionsCmd = &cobra.Command{
		Use:   "my-submissions",
		Short: "List your own ingest and mount submissions and where they stand",
		Args:  cobra.NoArgs,
		RunE:  runInspirationMySubmissions,
	}
	inspirationDismissCmd = &cobra.Command{
		Use:   "dismiss (--key <record_key>... | --all-closed)",
		Short: "Clear closed records from your own submissions view",
		Args:  cobra.NoArgs,
		RunE:  runInspirationDismiss,
	}
	inspirationUndoCmd = &cobra.Command{
		Use:   "undo <operation_id>",
		Short: "Undo your latest operation (one step)",
		Long: "Undo your latest operation (one step). Only the most recent operation of the person asking can be undone; " +
			"every write command's receipt carries its operation_id.\n\n" + inspirationAccessNote,
		Args: exactArgs(1),
		RunE: runInspirationUndo,
	}
)

func init() {
	inspirationCmd.AddCommand(
		inspirationStatusCmd, inspirationListCmd, inspirationSearchCmd, inspirationItemCmd, inspirationIngestCmd,
		inspirationCategoryCmd, inspirationConceptCmd, inspirationMountCmd, inspirationUnmountCmd, inspirationReviewCmd,
		inspirationMySubmissionsCmd, inspirationDismissCmd, inspirationUndoCmd,
	)
	inspirationIngestCmd.AddCommand(inspirationIngestJobsCmd)
	inspirationCategoryCmd.AddCommand(inspirationCategoryCreateCmd)
	inspirationConceptCmd.AddCommand(inspirationConceptListCmd, inspirationConceptGetCmd, inspirationConceptCreateCmd, inspirationConceptUpdateCmd)
	inspirationReviewCmd.AddCommand(inspirationReviewListCmd, inspirationReviewDecideCmd, inspirationReviewBatchApproveCmd)

	for _, cmd := range []*cobra.Command{
		inspirationStatusCmd, inspirationListCmd, inspirationSearchCmd, inspirationItemCmd, inspirationIngestCmd, inspirationIngestJobsCmd,
		inspirationCategoryCreateCmd, inspirationConceptListCmd, inspirationConceptGetCmd, inspirationConceptCreateCmd, inspirationConceptUpdateCmd,
		inspirationMountCmd, inspirationUnmountCmd, inspirationReviewListCmd, inspirationReviewDecideCmd, inspirationReviewBatchApproveCmd,
		inspirationMySubmissionsCmd, inspirationDismissCmd, inspirationUndoCmd,
	} {
		cmd.Flags().String("output", "table", "Output format: table or json")
	}

	inspirationListCmd.Flags().String("category", "", "Only items in this category path")
	inspirationListCmd.Flags().String("concept", "", "Only items mounted on this concept")
	inspirationListCmd.Flags().String("type", "", "Only this content type: video or post")
	inspirationListCmd.Flags().Int("limit", 0, "Return at most this many items (0 = the library default)")
	inspirationListCmd.Flags().Int("offset", 0, "Skip this many items")
	inspirationSearchCmd.Flags().Int("limit", 0, "Return at most this many items (0 = the library default)")

	inspirationIngestCmd.Flags().String("input", "", "The link or share text to ingest")
	inspirationIngestCmd.Flags().String("file", "", "Read the link or share text from this file")
	inspirationIngestCmd.Flags().String("note", "", "A note to keep with the submission")
	inspirationIngestJobsCmd.Flags().Bool("all", false, "List everyone's ingest jobs (admin)")

	inspirationCategoryCreateCmd.Flags().String("path", "", "Category path to create")
	_ = inspirationCategoryCreateCmd.MarkFlagRequired("path")
	inspirationCategoryCreateCmd.Flags().String("description", "", "Category description (defaults to its path)")

	registerInspirationConceptBodyFlags(inspirationConceptCreateCmd, true)
	inspirationConceptCreateCmd.Flags().String("id", "", "Stable concept id: letters, digits, - and _")
	_ = inspirationConceptCreateCmd.MarkFlagRequired("id")
	inspirationConceptCreateCmd.Flags().String("reason", "", "Why this concept is proposed")
	inspirationConceptCreateCmd.Flags().String("status", "", "Initial status: active or proposed")
	registerInspirationConceptBodyFlags(inspirationConceptUpdateCmd, false)
	inspirationConceptUpdateCmd.Flags().String("status", "", "Concept status (admin): active, proposed, archived or rejected")

	inspirationMountCmd.Flags().String("item", "", "The gallery item's item_key")
	inspirationMountCmd.Flags().String("note", "", "Why this item shows the concept")
	inspirationMountCmd.Flags().Float64("start", 0, "Slice start in seconds (video items)")
	inspirationMountCmd.Flags().Float64("end", 0, "Slice end in seconds (video items)")
	inspirationMountCmd.Flags().String("preferred-media", "", "Preferred sample media: audio or video (video items)")
	inspirationMountCmd.Flags().Int("paragraph", 0, "Highlighted paragraph index, 0-based (post items)")
	inspirationUnmountCmd.Flags().String("item", "", "The sample's item_key")

	inspirationReviewListCmd.Flags().String("kind", "all", "Only this kind: all, unsorted, uncertain, newcat, concept or mount")
	inspirationReviewDecideCmd.Flags().String("id", "", "The review item's review_id, as listed")
	inspirationReviewDecideCmd.Flags().String("action", "", "approve, reclassify or reject")
	inspirationReviewDecideCmd.Flags().String("category", "", "The category path for reclassify")
	inspirationReviewDecideCmd.Flags().String("reason", "", "Reject reason (optional)")

	inspirationDismissCmd.Flags().StringSlice("key", nil, "Record keys from `my-submissions` (repeatable)")
	inspirationDismissCmd.Flags().Bool("all-closed", false, "Clear every closed record in your view")
}

// registerInspirationConceptBodyFlags declares what a concept page carries.
// required marks title and category as required, as create needs them;
// update sends only what is passed.
func registerInspirationConceptBodyFlags(cmd *cobra.Command, required bool) {
	cmd.Flags().String("title", "", "Display title")
	cmd.Flags().String("category", "", "Category path the concept belongs to")
	cmd.Flags().String("definition", "", "Definition (Markdown)")
	// A scenario is a sentence, so a comma in it is text, not a separator.
	cmd.Flags().StringArray("scenario", nil, "One applicable scenario (repeatable)")
	cmd.Flags().StringSlice("related", nil, "A related concept id (repeatable)")
	if required {
		_ = cmd.MarkFlagRequired("title")
		_ = cmd.MarkFlagRequired("category")
	}
}

func inspirationOutput(cmd *cobra.Command) (string, error) {
	output, _ := cmd.Flags().GetString("output")
	if output != "json" && output != "table" {
		return "", fmt.Errorf("output must be table or json")
	}
	return output, nil
}

// inspirationRelay keeps the library's own words instead of replacing a
// structured refusal or validation error with a generic HTTP status.
func inspirationRelay(err error) error {
	var httpErr *cli.HTTPError
	if errors.As(err, &httpErr) {
		var body struct {
			Message string `json:"message"`
		}
		if json.Unmarshal([]byte(httpErr.Body), &body) == nil && body.Message != "" {
			return cli.WithUserMessage(body.Message, err)
		}
	}
	return err
}

// inspirationGet fetches path and prints it in the requested format.
func inspirationGet(cmd *cobra.Command, client *cli.APIClient, path string, columns ...string) error {
	output, err := inspirationOutput(cmd)
	if err != nil {
		return err
	}
	var raw json.RawMessage
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	if err := client.GetJSON(ctx, path, &raw); err != nil {
		return inspirationRelay(err)
	}
	return printInspiration(os.Stdout, raw, output, columns...)
}

// inspirationSend posts body to path and prints the receipt.
func inspirationSend(cmd *cobra.Command, client *cli.APIClient, method, path string, body any, columns ...string) error {
	output, err := inspirationOutput(cmd)
	if err != nil {
		return err
	}
	var raw json.RawMessage
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	send := client.PostJSON
	if method == http.MethodPut {
		send = client.PutJSON
	}
	if err := send(ctx, path, body, &raw); err != nil {
		return inspirationRelay(err)
	}
	return printInspiration(os.Stdout, raw, output, columns...)
}

// printInspiration prints the library's answer: unchanged as JSON, or as a
// table of columns when the answer is one list and columns are known;
// anything else is printed as indented JSON, so no field the library sends is
// ever dropped.
func printInspiration(w io.Writer, raw json.RawMessage, output string, columns ...string) error {
	if output == "json" {
		return cli.PrintJSON(w, raw)
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return cli.PrintJSON(w, raw)
	}
	rows, ok := inspirationList(value)
	if !ok || len(columns) == 0 {
		return cli.PrintJSON(w, value)
	}
	if len(rows) == 0 {
		fmt.Fprintln(os.Stderr, "Nothing to list.")
		return nil
	}
	table := make([][]string, 0, len(rows))
	for _, row := range rows {
		record, _ := row.(map[string]any)
		cells := make([]string, len(columns))
		for i, column := range columns {
			value := inspirationField(record, column)
			if column == "created_at" {
				value = inspirationTimestamp(value)
			}
			cells[i] = inspirationCell(value)
		}
		table = append(table, cells)
	}
	headers := make([]string, len(columns))
	for i, column := range columns {
		headers[i] = strings.ToUpper(column)
	}
	cli.PrintTable(w, headers, table)
	return nil
}

// inspirationList finds the rows in a library answer: a bare list, or the one
// list inside an envelope such as {"items": [...], "total": 12}. An answer
// with no list, or more than one, is not a table.
func inspirationList(value any) ([]any, bool) {
	switch v := value.(type) {
	case []any:
		return v, true
	case map[string]any:
		var rows []any
		for _, field := range v {
			if list, ok := field.([]any); ok {
				if rows != nil {
					return nil, false
				}
				rows = list
			}
		}
		return rows, rows != nil
	}
	return nil, false
}

// inspirationField reads a column off a row, then off the nested item or
// concept cards carried by review entries and submissions.
func inspirationField(record map[string]any, column string) any {
	if column == "title" && record["kind"] == "newcat" {
		return record["category"]
	}
	if value, ok := record[column]; ok {
		return value
	}
	for _, nested := range []string{"item", "concept"} {
		if card, ok := record[nested].(map[string]any); ok {
			key := column
			if nested == "concept" && column == "concept_title" {
				key = "title"
			}
			if value, ok := card[key]; ok {
				return value
			}
		}
	}
	return nil
}

// inspirationTimestamp renders kb's ISO timestamps and legacy Unix seconds in
// the reader's local timezone. Unknown values remain visible unchanged.
func inspirationTimestamp(value any) any {
	var at time.Time
	switch v := value.(type) {
	case string:
		parsed, err := time.Parse(time.RFC3339Nano, v)
		if err != nil {
			return value
		}
		at = parsed
	case float64:
		seconds := int64(v)
		at = time.Unix(seconds, int64((v-float64(seconds))*float64(time.Second)))
	default:
		return value
	}
	return at.Local().Format(time.DateTime)
}

func inspirationCell(value any) string {
	switch v := value.(type) {
	case nil:
		return ""
	case string, bool:
		return fmt.Sprint(v)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case map[string]any, []any:
		encoded, _ := json.Marshal(v)
		return string(encoded)
	default:
		return fmt.Sprint(v)
	}
}

func runInspirationStatus(cmd *cobra.Command, _ []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationGet(cmd, client, inspirationRoute+"/status")
}

func runInspirationList(cmd *cobra.Command, _ []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	query := url.Values{}
	if v, _ := cmd.Flags().GetString("category"); v != "" {
		query.Set("category", v)
	}
	if v, _ := cmd.Flags().GetString("concept"); v != "" {
		query.Set("concept_id", v)
	}
	if v, _ := cmd.Flags().GetString("type"); v != "" {
		if v != "video" && v != "post" {
			return fmt.Errorf("--type must be video or post")
		}
		query.Set("content_type", v)
	}
	if n, _ := cmd.Flags().GetInt("limit"); n > 0 {
		query.Set("limit", fmt.Sprint(n))
	}
	if n, _ := cmd.Flags().GetInt("offset"); n > 0 {
		query.Set("offset", fmt.Sprint(n))
	}
	path := inspirationRoute + "/items"
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	return inspirationGet(cmd, client, path, "item_key", "content_type", "title", "category")
}

func runInspirationSearch(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	query := url.Values{"q": []string{args[0]}}
	if n, _ := cmd.Flags().GetInt("limit"); n > 0 {
		query.Set("limit", fmt.Sprint(n))
	}
	return inspirationGet(cmd, client, inspirationRoute+"/items?"+query.Encode(), "item_key", "content_type", "title", "category")
}

// splitInspirationItemRef reads <platform>/<platform_item_id>.
func splitInspirationItemRef(ref string) (platform, itemID string, err error) {
	platform, itemID, ok := strings.Cut(ref, "/")
	if !ok || platform == "" || itemID == "" || strings.Contains(itemID, "/") {
		return "", "", fmt.Errorf("item must be <platform>/<platform_item_id>, got %q", ref)
	}
	return platform, itemID, nil
}

func runInspirationItem(cmd *cobra.Command, args []string) error {
	platform, itemID, err := splitInspirationItemRef(args[0])
	if err != nil {
		return err
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationGet(cmd, client, inspirationRoute+"/items/"+url.PathEscape(platform)+"/"+url.PathEscape(itemID))
}

func runInspirationIngest(cmd *cobra.Command, _ []string) error {
	input, _ := cmd.Flags().GetString("input")
	file, _ := cmd.Flags().GetString("file")
	if input != "" && file != "" {
		return fmt.Errorf("pass --input or --file, not both")
	}
	if file != "" {
		data, err := os.ReadFile(file)
		if err != nil {
			return fmt.Errorf("read --file: %w", err)
		}
		input = string(data)
	}
	if strings.TrimSpace(input) == "" {
		info, err := os.Stdin.Stat()
		if err != nil || info.Mode()&os.ModeCharDevice != 0 {
			return fmt.Errorf("pass the link or share text with --input or --file, or pipe it on stdin")
		}
		data, err := io.ReadAll(os.Stdin)
		if err != nil {
			return fmt.Errorf("read stdin: %w", err)
		}
		input = string(data)
	}
	note, _ := cmd.Flags().GetString("note")
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/ingest",
		map[string]any{"input": strings.TrimSpace(input), "note": note}, "item_key", "status", "code")
}

func runInspirationIngestJobs(cmd *cobra.Command, _ []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	path := inspirationRoute + "/ingest/jobs"
	if all, _ := cmd.Flags().GetBool("all"); all {
		path += "?scope=all"
	}
	return inspirationGet(cmd, client, path, "batch_id", "item_key", "title", "status", "error_code", "created_at")
}

func runInspirationCategoryCreate(cmd *cobra.Command, _ []string) error {
	path, _ := cmd.Flags().GetString("path")
	body := map[string]any{"path": path}
	if cmd.Flags().Changed("description") {
		body["description"], _ = cmd.Flags().GetString("description")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/categories", body, "operation_id")
}

func runInspirationConceptList(cmd *cobra.Command, _ []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationGet(cmd, client, inspirationRoute+"/concepts", "concept_id", "title", "category", "status")
}

func runInspirationConceptGet(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationGet(cmd, client, inspirationRoute+"/concepts/"+url.PathEscape(args[0]))
}

// inspirationConceptBody collects the page fields that were passed. Creating
// needs the id, and a definition key even when it is empty: kb rejects a
// page without either.
func inspirationConceptBody(cmd *cobra.Command, creating bool) map[string]any {
	body := map[string]any{}
	if creating {
		body["concept_id"], _ = cmd.Flags().GetString("id")
		body["definition"], _ = cmd.Flags().GetString("definition")
	}
	for name, key := range map[string]string{"title": "title", "category": "category"} {
		if cmd.Flags().Changed(name) {
			body[key], _ = cmd.Flags().GetString(name)
		}
	}
	if cmd.Flags().Changed("definition") {
		body["definition"], _ = cmd.Flags().GetString("definition")
	}
	if cmd.Flags().Changed("scenario") {
		body["scenarios"], _ = cmd.Flags().GetStringArray("scenario")
	}
	if cmd.Flags().Changed("related") {
		body["related_concepts"], _ = cmd.Flags().GetStringSlice("related")
	}
	if creating && cmd.Flags().Changed("reason") {
		body["reason"], _ = cmd.Flags().GetString("reason")
	}
	if cmd.Flags().Changed("status") {
		body["status"], _ = cmd.Flags().GetString("status")
	}
	return body
}

func runInspirationConceptCreate(cmd *cobra.Command, _ []string) error {
	body := inspirationConceptBody(cmd, true)
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/concepts", body, "operation_id")
}

func runInspirationConceptUpdate(cmd *cobra.Command, args []string) error {
	body := inspirationConceptBody(cmd, false)
	if len(body) == 0 {
		return fmt.Errorf("pass at least one of --title, --category, --definition, --scenario, --related or --status")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPut, inspirationRoute+"/concepts/"+url.PathEscape(args[0]), body, "operation_id")
}

func runInspirationMount(cmd *cobra.Command, args []string) error {
	item, _ := cmd.Flags().GetString("item")
	if item == "" {
		return fmt.Errorf("--item is required")
	}
	body := map[string]any{"item_key": item}
	if note, _ := cmd.Flags().GetString("note"); note != "" {
		body["note"] = note
	}
	if cmd.Flags().Changed("start") {
		start, _ := cmd.Flags().GetFloat64("start")
		body["start_seconds"] = start
	}
	if cmd.Flags().Changed("end") {
		end, _ := cmd.Flags().GetFloat64("end")
		body["end_seconds"] = end
	}
	if media, _ := cmd.Flags().GetString("preferred-media"); media != "" {
		body["preferred_media"] = media
	}
	if cmd.Flags().Changed("paragraph") {
		paragraph, _ := cmd.Flags().GetInt("paragraph")
		body["highlight_paragraph"] = paragraph
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/concepts/"+url.PathEscape(args[0])+"/mount", body, "operation_id")
}

func runInspirationUnmount(cmd *cobra.Command, args []string) error {
	item, _ := cmd.Flags().GetString("item")
	if item == "" {
		return fmt.Errorf("--item is required")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/concepts/"+url.PathEscape(args[0])+"/unmount",
		map[string]any{"item_key": item}, "operation_id")
}

func runInspirationReviewList(cmd *cobra.Command, _ []string) error {
	kind, _ := cmd.Flags().GetString("kind")
	switch kind {
	case "all", "unsorted", "uncertain", "newcat", "concept", "mount":
	default:
		return fmt.Errorf("--kind must be all, unsorted, uncertain, newcat, concept or mount")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationGet(cmd, client, inspirationRoute+"/review?kind="+kind, "review_id", "kind", "title", "concept_title", "category")
}

func runInspirationReviewDecide(cmd *cobra.Command, _ []string) error {
	id, _ := cmd.Flags().GetString("id")
	if id == "" {
		return fmt.Errorf("--id is required")
	}
	action, _ := cmd.Flags().GetString("action")
	category, _ := cmd.Flags().GetString("category")
	switch action {
	case "approve", "reject":
	case "reclassify":
		if category == "" {
			return fmt.Errorf("--action reclassify needs --category")
		}
	default:
		return fmt.Errorf("--action must be approve, reclassify or reject")
	}
	body := map[string]any{"review_id": id, "action": action}
	if category != "" {
		body["category"] = category
	}
	if cmd.Flags().Changed("reason") {
		reason, _ := cmd.Flags().GetString("reason")
		body["reject_reason"] = reason
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/review/decide", body, "operation_id")
}

func runInspirationReviewBatchApprove(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/review/batch-approve", map[string]any{"review_ids": args}, "operation_id")
}

func runInspirationMySubmissions(cmd *cobra.Command, _ []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationGet(cmd, client, inspirationRoute+"/my-submissions", "record_key", "state", "title")
}

func runInspirationDismiss(cmd *cobra.Command, _ []string) error {
	keys, _ := cmd.Flags().GetStringSlice("key")
	all, _ := cmd.Flags().GetBool("all-closed")
	if all == (len(keys) > 0) {
		return fmt.Errorf("pass either --key <record_key> or --all-closed")
	}
	body := map[string]any{}
	if all {
		body["all_closed"] = true
	} else {
		body["record_keys"] = keys
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/my-submissions/dismiss", body, "operation_id")
}

func runInspirationUndo(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	return inspirationSend(cmd, client, http.MethodPost, inspirationRoute+"/operations/"+url.PathEscape(args[0])+"/undo", map[string]any{}, "operation_id")
}
