set shell := ["bash", "-euo", "pipefail", "-c"]

default:
    @just --list

# Install development dependencies from the lockfiles.
deps plugin="": (_each plugin "npm ci --include=dev")

# Run the plugin typecheck and tests.
check plugin="": (_each plugin "npm run typecheck && npm test")

# Build the plugin bundles.
build plugin="": (_each plugin "npm run build")

# Sync a plugin's SDK pin to the installed BB and refresh its dependencies.
types plugin: (_each plugin "bb plugin types && npm install --include=dev")

# Install a plugin from this checkout, with its dependencies refreshed first (the shared
# packages/ code is linked as one).
install plugin: (deps plugin) (build plugin)
    bb plugin install path:. --plugin {{ quote(plugin) }} --yes

# Validate public marketplace listings.
publish-check plugin="": (_each plugin "bb plugin publish --check")

# Publish a plugin by pushing the current branch and its version tag to origin.
publish plugin: (check plugin) (build plugin) (publish-check plugin)
    #!/usr/bin/env bash
    set -euo pipefail
    dir=$(just _plugin-dirs {{ quote(plugin) }})
    if [[ -n $(git status --porcelain) ]]; then
        echo "Commit the release files before publishing." >&2
        exit 1
    fi
    branch=$(git branch --show-current)
    if [[ -z "$branch" ]]; then
        echo "Check out a branch before publishing." >&2
        exit 1
    fi
    version=$(jq -er '.version' "$dir/package.json")
    tag="${dir##*/}/v$version"
    if git show-ref --verify --quiet "refs/tags/$tag"; then
        if [[ $(git rev-parse "refs/tags/$tag^{commit}") != $(git rev-parse HEAD) ]]; then
            echo "Release tag $tag already points to another commit." >&2
            exit 1
        fi
    else
        git tag -a "$tag" -m "$tag"
    fi
    gh repo edit --add-topic bb-plugin
    git push --atomic origin "HEAD:refs/heads/$branch" "refs/tags/$tag"

[private]
_each plugin command:
    #!/usr/bin/env bash
    set -euo pipefail
    dirs=$(just _plugin-dirs {{ quote(plugin) }})
    while IFS= read -r dir; do
        (cd "$dir" && {{ command }})
    done <<< "$dirs"

[private]
_plugin-dirs plugin:
    @jq -er --arg plugin {{ quote(plugin) }} '.plugins[] | select($plugin == "" or .name == $plugin) | .source' .bb/plugins.json || { echo "No matching plugins in .bb/plugins.json" >&2; exit 1; }
