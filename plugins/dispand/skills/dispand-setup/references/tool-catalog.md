# The tool catalog

Ready-made tools a draft's agents name as `catalog:<id>`. Their owner signs in to each, or
gives its key, in Dispand once the setup is in: a draft holds no credentials.

- `catalog:github`, GitHub: Repositories, issues, pull requests and code search, as the account of the token.
  - `get_me` (reads): Get my user profile
  - `get_teams` (reads): Get teams
  - `get_team_members` (reads): Get team members
  - `search_repositories` (reads): Search repositories
  - `get_file_contents` (reads): Get file or directory contents
  - `search_code` (reads): Search code
  - `search_commits` (reads): Search commits
  - `list_branches` (reads): List branches
  - `list_commits` (reads): List commits
  - `get_commit` (reads): Get commit details
  - `list_tags` (reads): List tags
  - `get_tag` (reads): Get tag details
  - `list_releases` (reads): List releases
  - `get_latest_release` (reads): Get latest release
  - `get_release_by_tag` (reads): Get a release by tag name
  - `list_repository_collaborators` (reads): List repository collaborators
  - `list_issues` (reads): List issues
  - `search_issues` (reads): Search issues
  - `issue_read` (reads): Get issue details
  - `get_label` (reads): Get a specific label from a repository
  - `list_issue_types` (reads): List available issue types
  - `list_issue_fields` (reads): List issue fields
  - `list_pull_requests` (reads): List pull requests
  - `search_pull_requests` (reads): Search pull requests
  - `pull_request_read` (reads): Get details for a single pull request
  - `search_users` (reads): Search users
  - `list_notifications` (reads): List notifications
  - `issue_write`: Create or update issue/pull request
- `catalog:firecrawl`, Firecrawl: Scrape, crawl, map and search the web, with clean Markdown results.
  - `firecrawl_scrape`: Scrape one page's content, as Markdown
  - `firecrawl_map`: List the URLs of a site
  - `firecrawl_search`: Search the web, with optional content of the results
  - `firecrawl_crawl`: Crawl the pages under a site
  - `firecrawl_check_crawl_status` (reads): Check the status of a crawl
- `catalog:gmail`, Gmail: Search and read mail, and draft replies, through Google's hosted Gmail server, for Google Workspace accounts; if it doesn't take yours, use Gmail (on a runner). Signs in with the Google client your install provides, if any, or with your own Google Cloud OAuth client; its compose scope also allows sending, which asks by default.
  - `search_threads` (reads) (a poll trigger may read it): Search threads
  - `get_thread` (reads): Get a thread
  - `get_message` (reads): Get a message
  - `list_drafts` (reads): List drafts
  - `get_draft` (reads): Get a draft
  - `list_labels` (reads): List labels
  - `create_draft`: Create a draft
