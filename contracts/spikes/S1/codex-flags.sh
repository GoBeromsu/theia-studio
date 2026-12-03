#!/usr/bin/env bash
# Feature switches the C3 codex adapter passes on top of codex-iso.sh. Source this file, then use
# "${CODEX_LOCKDOWN[@]}" as extra args.
CODEX_LOCKDOWN=()
for f in apps plugins remote_plugin image_generation goals multi_agent collaboration_modes \
         browser_use browser_use_external computer_use in_app_browser hooks \
         skill_search skill_mcp_dependency_install tool_suggest sleep_tool multi_agent_v2; do
  CODEX_LOCKDOWN+=(--disable "$f")
done
CODEX_LOCKDOWN+=(-c 'web_search="disabled"' -c 'project_doc_max_bytes=0' \
  -c 'skills.include_instructions=false')
