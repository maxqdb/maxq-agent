import { operations } from '../shared/operations.mjs';
import { profiles, profileMode } from '../shared/profile.mjs';

export const scripts = {
  bash: `_maxq_agent() {
  local choices
  COMPREPLY=()
  (( COMP_CWORD > 0 && COMP_CWORD <= 3 )) || return 0
  choices=$(maxq-agent __complete "\${COMP_WORDS[@]:1:COMP_CWORD-1}")
  COMPREPLY=( $(compgen -W "$choices" -- "\${COMP_WORDS[COMP_CWORD]}") )
}
complete -F _maxq_agent maxq-agent`,
  zsh: `_maxq_agent() {
  local -a choices
  (( CURRENT >= 2 && CURRENT <= 4 )) || return 0
  choices=("\${(@f)$(maxq-agent __complete "\${words[@]:1:$((CURRENT - 2))}")}")
  compadd -- "$choices[@]"
}
compdef _maxq_agent maxq-agent`,
  fish: `function __maxq_agent
  set -l words (commandline -opc)
  if test (count $words) -le 3
    maxq-agent __complete $words[2..-1]
  end
end
complete -c maxq-agent -f -a '(__maxq_agent)'`,
};

export function suggestions(profile, command) {
  if (!profile) return ['help', 'version', 'connect', 'profiles', 'skill', 'completion', 'env', ...profiles()];
  if (profile === 'completion' && !command) return Object.keys(scripts);
  if (command && !['schema', 'help'].includes(command)) return [];
  const mode = profileMode(profile);
  if (!['read', 'write', 'audit'].includes(mode)) return [];
  const names = Object.keys(operations({ mode }));
  return command ? names : ['help', 'schema', 'skill', ...(profile === 'env' ? [] : ['renew']), ...names];
}
