export function registryPathParts(namespace = 'ccscx') {
  return [namespace, 'registry']
}

export const tasksDirName = 'tasks'

export const taskDocPath = (tasksDir: string, taskId: string) => `${tasksDir.replace(/\/$/, '')}/${taskId}.json`
