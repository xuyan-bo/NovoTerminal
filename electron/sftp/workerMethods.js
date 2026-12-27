const LOCAL_METHODS = ['localExists', 'localList', 'drives', 'localMkdir', 'localCreateFile', 'localRename', 'localUnlink'];
const REMOTE_METHODS = ['list', 'stat', 'readHead', 'fetchToLocal', 'mkdir', 'mkdirp', 'rename', 'unlink', 'chmod', 'createFile'];
const SFTP_WORKER_METHODS = [
  ...LOCAL_METHODS, ...REMOTE_METHODS,
  'download', 'pauseTask', 'markCanceled', 'pauseTasks', 'cancelTasks', 'listTasks', 'ownedTasks',
];

module.exports = { LOCAL_METHODS, REMOTE_METHODS, SFTP_WORKER_METHODS };
