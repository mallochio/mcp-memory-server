# Local CI. The pre-push hook in .githooks runs `check` before any push to main, then signs off the commit.

# Lint, typecheck, and run the tests.
check: lint typecheck test

lint:
    npm run lint

typecheck:
    npm run typecheck

test:
    npm test

# Report how well recall finds the right note and how often it returns nothing for an absent topic.
# Not part of `check`: it prints numbers for tuning src/rank.ts and asserts nothing.
eval:
    npm run eval

# Use the committed hooks in .githooks. Run once per clone.
install-hooks:
    git config core.hooksPath .githooks

# Check and sign off HEAD after it is on GitHub, for a commit that reached it without the hook.
signoff: check
    gh signoff
