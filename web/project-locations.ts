import type {Project} from './api';

// 只给同名项目加一行位置。上一级也重名时，向上多显示一层，直到能区分。
export function projectLocations(projects: Project[]) {
  const groups = new Map<string, Project[]>();
  const locations = new Map<string, string>();
  for (const item of projects) {
    const key = item.name.toLowerCase();
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const parents = group.map(item => item.path.split(/[\\/]+/).filter(Boolean).slice(0, -1));
    for (let depth = 1; ; depth++) {
      const labels = parents.map((parts, i) => parts.slice(-depth).join(' / ') || group[i].path);
      if (new Set(labels.map(label => label.toLowerCase())).size === group.length ||
          parents.every(parts => parts.length <= depth)) {
        group.forEach((item, i) => locations.set(item.id, labels[i]));
        break;
      }
    }
  }
  return locations;
}
