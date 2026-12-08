# Sourced by every non-interactive bash in the runner image (BASH_ENV) and by
# login shells (/etc/profile.d). It brings in the variables `dev-env up` wrote
# for the repo under work, so a test command run from the agent's Bash tool
# sees the same TEST_DATABASE_ADMIN_URL, REDIS_URL and REQUIRE_* that CI sets.
#
# Silent when there is no dev environment: most runs have none, and this runs
# before every command.
if [ -r /var/lib/dev-env/env.sh ]; then
  . /var/lib/dev-env/env.sh
fi
