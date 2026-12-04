# Review a proposed skill

Review one candidate at a time. Identify the exact upstream commit or artifact digest, license, and repository problem it would solve. Work from a copy supplied for review. Inspect the skill instructions, bundled files, installer and update paths, dependencies, tool permissions, and data destinations. Look for obfuscated content, instructions to conceal actions, credential access, and automatic execution or uploads.

If an already vetted NVIDIA SkillSpector CLI is available, scan the pinned candidate with `--no-llm` in a disposable environment with networking disabled and only the candidate mounted read-only. Keep the checkout and credentials outside it. Use individual findings as leads for manual review. If the scanner is unavailable or coverage is incomplete, record that and finish the source review without installing anything.

Recommend adopt, adapt a specific practice, or skip. Explain the permissions and dependencies adoption would require. Leave installation and permissions to the maintainer's separate approval.
