package main

// Keep fork migration registration separate from the upstream index catalog.
// SQL files (including 9009_labrastro_wakeup_conversation_provenance, which has
// no concurrent index) are discovered automatically by full stem.
// 9048_labrastro_baseline_module_chapters is DDL-only and needs no index hook.
// Both maps are needed: the runner uses hooks, and the migration audit checks
// the catalog against every concurrent CREATE INDEX statement.
func init() {
	for version, index := range map[string]string{
		"9108_labrastro_intent_lookup":                        "idx_project_intent_lookup",
		"9104_labrastro_release_audit_index":                  "idx_project_engineering_release_audit",
		"9100_labrastro_impact_action_index":                  "idx_project_baseline_impact_action",
		"9098_labrastro_review_verdict_index":                 "idx_issue_review_verdict",
		"9102_labrastro_wiki_agent_index":                     "idx_project_wiki_change_proposal",
		"9096_labrastro_pr_boundary_check_index":              "idx_issue_pr_boundary_check",
		"9094_labrastro_contract_assembly_receipt_index":      "idx_issue_contract_assembly_receipt",
		"9092_labrastro_issue_baseline_clause_binding_index":  "idx_issue_baseline_clause_binding_reverse",
		"9088_labrastro_baseline_clause_lineage_index":        "idx_baseline_clause_lineage",
		"9087_labrastro_baseline_clause_version_index":        "idx_baseline_clause_version",
		"9086_labrastro_baseline_clause_index":                "idx_baseline_clause",
		"9065_labrastro_message_delivery_route_listing_index": "idx_labrastro_message_delivery_route_listing",
		"9060_labrastro_baseline_review_client_key_index":     "idx_baseline_review_client_key",
		"9061_labrastro_baseline_annotation_active_index":     "idx_baseline_annotation_active",
		"9062_labrastro_baseline_annotation_ordinal_index":    "idx_baseline_annotation_ordinal",
		"9063_labrastro_baseline_review_batch_index":          "idx_baseline_review_batch",

		"9068_labrastro_baseline_page_slug_index":          "idx_project_baseline_page_slug",
		"9069_labrastro_baseline_revision_page_index":      "idx_project_baseline_revision_page",
		"9070_labrastro_baseline_revision_activity_index":  "idx_project_baseline_revision_activity",
		"9072_labrastro_baseline_thread_identity_index":    "idx_baseline_thread_identity",
		"9073_labrastro_baseline_thread_page_index":        "idx_baseline_thread_page",
		"9074_labrastro_baseline_comment_identity_index":   "idx_baseline_comment_identity",
		"9075_labrastro_baseline_comment_thread_index":     "idx_baseline_comment_thread",
		"9082_labrastro_baseline_section_summary_index":    "idx_baseline_section_summary",
		"9084_labrastro_engineering_issue_milestone_index": "idx_engineering_issue_milestone",
		"9078_labrastro_baseline_page_attachment_index":    "idx_attachment_baseline_page",

		"9040_labrastro_engineering_config_identity_index":   "idx_project_engineering_identity",
		"9041_labrastro_engineering_doc_identity_index":      "idx_project_baseline_doc_id",
		"9042_labrastro_engineering_doc_chapter_index":       "idx_project_baseline_doc_chapter",
		"9043_labrastro_engineering_revision_identity_index": "idx_project_baseline_revision_id",
		"9044_labrastro_engineering_revision_number_index":   "idx_project_baseline_revision_number",
		"9045_labrastro_engineering_candidate_index":         "idx_project_baseline_candidate",
		"9050_labrastro_quota_source_id_index":               "uq_quota_source_id",
		"9051_labrastro_quota_source_owner_index":            "idx_quota_source_owner",
		"9052_labrastro_quota_source_due_index":              "idx_quota_source_due",

		"9038_labrastro_media_job_running_index":              "idx_labrastro_media_job_running",
		"9036_labrastro_media_job_identity_index":             "idx_labrastro_media_job_id",
		"9037_labrastro_media_job_queue_index":                "idx_labrastro_media_job_queue",
		"9031_labrastro_agent_folder_id_index":                "idx_labrastro_agent_folder_id",
		"9032_labrastro_agent_folder_sibling_index":           "idx_labrastro_agent_folder_sibling",
		"9033_labrastro_agent_placement_identity_index":       "idx_labrastro_agent_placement_identity",
		"9034_labrastro_agent_squad_placement_identity_index": "idx_labrastro_agent_squad_placement_identity",

		"9026_labrastro_tip_chat_identity_index":                    "idx_labrastro_tip_chat_identity",
		"9027_labrastro_tip_chat_session_index":                     "idx_labrastro_tip_chat_session",
		"9017_labrastro_ysk_tip_id_index":                           "idx_labrastro_ysk_tip_id",
		"9018_labrastro_ysk_tip_issue_index":                        "idx_labrastro_ysk_tip_issue",
		"9019_labrastro_ysk_tip_anchor_index":                       "idx_labrastro_ysk_tip_anchor",
		"9020_labrastro_ysk_tip_report_index":                       "idx_labrastro_ysk_tip_report",
		"9021_labrastro_ysk_state_identity_index":                   "idx_labrastro_ysk_state_identity",
		"9022_labrastro_ysk_state_user_index":                       "idx_labrastro_ysk_state_user",
		"9023_labrastro_ysk_topic_identity_index":                   "idx_labrastro_ysk_topic_identity",
		"453_labrastro_message_route_identity_index":                "uq_labrastro_message_route_identity",
		"453_project_file_id_index":                                 "idx_project_file_id",
		"454_labrastro_message_delivery_dedup_index":                "uq_labrastro_message_delivery_dedup",
		"454_project_file_path_index":                               "idx_project_file_path",
		"455_labrastro_message_delivery_queue_index":                "idx_labrastro_message_delivery_queue",
		"455_project_file_version_id_index":                         "idx_project_file_version_id",
		"456_labrastro_message_delivery_listing_index":              "idx_labrastro_message_delivery_listing",
		"456_project_file_version_revision_index":                   "idx_project_file_version_revision",
		"457_labrastro_message_receipt_shard_index":                 "uq_labrastro_message_receipt_shard",
		"457_project_file_operation_id_index":                       "idx_project_file_operation_id",
		"458_labrastro_message_receipt_external_index":              "uq_labrastro_message_receipt_external",
		"458_project_file_operation_scope_index":                    "idx_project_file_operation_scope",
		"459_project_file_candidate_id_index":                       "idx_project_file_candidate_id",
		"460_labrastro_message_approved_target_active_index":        "uq_labrastro_message_approved_target_active",
		"460_project_file_candidate_list_index":                     "idx_project_file_candidate_list",
		"461_project_file_upload_id_index":                          "idx_project_file_upload_id",
		"462_project_file_upload_operation_index":                   "idx_project_file_upload_operation",
		"464_issue_dependency_audit_id_index":                       "idx_issue_dependency_audit_id",
		"465_issue_dependency_audit_workspace_index":                "idx_issue_dependency_audit_workspace",
		"466_issue_dependency_blocked_by_index":                     "idx_issue_dependency_blocked_by",
		"468_labrastro_message_route_source_identity_index":         "uq_labrastro_message_route_source_identity",
		"468_task_dependency_request_index":                         "idx_task_dependency_request",
		"469_labrastro_message_delivery_source_index":               "idx_labrastro_message_delivery_source",
		"470_labrastro_message_approved_target_source_active_index": "uq_labrastro_message_approved_target_source_active",
		"473_labrastro_message_project_approval_index":              "uq_labrastro_message_approved_target_project_active",
		"475_labrastro_message_feedback_identity_index":             "uq_labrastro_message_feedback_identity",
		"476_labrastro_message_feedback_pending_index":              "idx_labrastro_message_feedback_pending",
		"477_labrastro_message_feedback_comment_index":              "idx_labrastro_message_feedback_comment",
		"9002_labrastro_skill_folder_id_index":                      "idx_labrastro_skill_folder_id",
		"9003_labrastro_skill_package_id_index":                     "idx_labrastro_skill_package_id",
		"9004_labrastro_skill_package_source_index":                 "idx_labrastro_skill_package_source",
		"9005_labrastro_skill_placement_skill_index":                "idx_labrastro_skill_placement_skill",
		"9006_labrastro_skill_placement_source_index":               "idx_labrastro_skill_placement_source",
		"9007_labrastro_skill_folder_source_index":                  "idx_labrastro_skill_folder_source",
		"9008_labrastro_skill_folder_sibling_index":                 "idx_labrastro_skill_folder_sibling",
		"9010_labrastro_message_delivery_run_index":                 "idx_labrastro_message_delivery_run",
		"9011_labrastro_message_delivery_sending_index":             "idx_labrastro_message_delivery_sending",
		"9012_labrastro_message_inbox_scan_index":                   "idx_labrastro_message_inbox_scan",
		"9013_labrastro_message_activity_scan_index":                "idx_labrastro_message_activity_scan",
		"9014_labrastro_message_comment_scan_index":                 "idx_labrastro_message_comment_scan",
	} {
		concurrentIndexCleanups[version] = index
		preMigrationHooks[version] = cleanupInvalidConcurrentIndexHook(index)
	}
	for version, index := range map[string]string{
		"472_labrastro_message_drop_preview_approval_index": "uq_labrastro_message_approved_target_source_active",
	} {
		concurrentDownIndexCleanups[version] = index
		preRollbackHooks[version] = cleanupInvalidConcurrentIndexHook(index)
	}
}
