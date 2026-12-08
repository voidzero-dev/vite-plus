export default {
  staged: {
    'entry *.json': process.platform === 'win32' ? 'cmd.exe /d /c vp fmt' : 'vp fmt',
  },
};
