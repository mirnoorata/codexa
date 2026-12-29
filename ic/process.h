// Opt-in local tools only. The caller supplies the executable and argv.
// Stage stdin before launching the child. Drain stdout while the tool runs.
#include <signal.h>
#include <sys/mman.h>
#include <poll.h>
#include <sys/wait.h>
#include <math.h>
static char scan_dir[64];
static char command_buf[65536], *command_argv[66];
static int command_bytes,command_count;
static int32_t ic_process_arg(IcStr arg,int32_t reset) {
  if(reset) command_bytes=command_count=0;
  if(command_count>=65 || host_path(arg,command_buf+command_bytes,sizeof(command_buf)-command_bytes)) return -1;
  command_argv[command_count++]=command_buf+command_bytes;
  command_argv[command_count]=NULL;
  command_bytes+=arg.len+1;
  return 0;
}
static int32_t ic_process_run(IcStr input,uint8_t *output,int32_t cap,int32_t timeout,IcStr cwd,int32_t allowed) {
  char dir[4096];
  if(cwd.len && host_path(cwd,dir,sizeof dir)) return -1;
  if(!command_count || command_buf[0]!='/' || timeout<1 || cap<0) return -1;
  int in=memfd_create("stdin",MFD_CLOEXEC), out[2]={-1,-1};
  int n=-1,status=0;
  if(in<3 || write(in,input.data,input.len)!=input.len || lseek(in,0,SEEK_SET)) goto finish;
  // Only the reader is nonblocking. A normal tool can write more than a pipeful.
  if(cap && (pipe2(out,O_CLOEXEC) || out[0]<3 || fcntl(out[0],F_SETFL,O_NONBLOCK)<0)) goto finish;
  pid_t child=fork();
  if(child<0) goto finish;
  if(!child) {
    if(cwd.len && chdir(dir)) _exit(126);
    int nullfd=open("/dev/null",O_WRONLY|O_CLOEXEC);
    if(setpgid(0,0) || dup2(in,0)<0 ||
       dup2(cap ? out[1] : nullfd,1)<0 || dup2(nullfd,2)<0) _exit(126);
    close_range(3,~0U,0);
    const char *allowed[]={"PATH=","LANG=","LC_ALL=","TMPDIR=","TEMP=","TMP="};
    char *env[8]={0};
    int count=0;
    for(size_t i=0;i<6;i++) {
      for(char **p=environ;*p;p++) {
        if(!strncmp(*p,allowed[i],strlen(allowed[i]))) { env[count++]=*p;break; }
      }
    }
    char home[80];
    if(scan_dir[0]) {
      snprintf(home,sizeof home,"HOME=%s",scan_dir);
      env[count++]=home;
    }
    execve(command_buf,command_argv,env);
    _exit(127);
  }
  setpgid(child,child);
  if(cap) { close(out[1]); out[1]=-1; }
  int used=0, eof=!cap;
  int64_t end=monotonic_millis()+timeout;
  while(monotonic_millis()<end) {
    // Keep the PID reserved until group cleanup. Drain queued bytes even
    // after exit, without waiting for descendants to close inherited stdout.
    siginfo_t info={0};
    if(waitid(P_PID,child,&info,WEXITED|WNOHANG|WNOWAIT)<0) {
      if(errno==EINTR) continue;
      break;
    }
    if(!eof) {
      ssize_t got=read(out[0],output+used,cap-used);
      if(got>0) {
        used+=got;
        if(used>=cap) break;
        continue;
      }
      if(!got) eof=1;
      else if(errno==EINTR) continue;
      else if(errno!=EAGAIN) break;
    }
    if(info.si_pid==child) {
      if(info.si_code==CLD_EXITED && info.si_status<=allowed) n=used;
      break;
    }
    if(eof) usleep(1000);
    else {
      struct pollfd fd={.fd=out[0],.events=POLLIN};
      if(poll(&fd,1,1)<0 && errno!=EINTR) break;
    }
  }
  kill(-child,SIGKILL);
  kill(child,SIGKILL);
  while(waitpid(child,&status,0)<0 && errno==EINTR) {}
finish:
  if(in>=0) close(in);
  if(out[0]>=0) close(out[0]);
  if(out[1]>=0) close(out[1]);
  return n;
}
static int32_t ic_decimal(IcStr s,double *v,int32_t index) {
  char buf[80],*end;
  if(host_path(s,buf,sizeof buf)) return -1;
  double x=strtod(buf,&end);
  if(*end || !isfinite(x) || fabs(x)>1e30) return -1;
  v[index]=x;
  return 0;
}
// Resolve only absolute PATH entries before switching to the repository.
static int32_t ic_process_tool(IcStr name) {
  const char *p=getenv("PATH");
  while(p && *p) {
    const char *end=strchr(p,':');
    size_t n=end ? (size_t)(end-p) : strlen(p);
    char buf[4096];
    if(*p=='/' && n+1+name.len<sizeof buf) {
      memcpy(buf,p,n);
      buf[n++]='/';
      memcpy(buf+n,name.data,name.len);
      n+=name.len;
      buf[n]=0;
      struct stat st;
      if(!stat(buf,&st) && S_ISREG(st.st_mode) && !access(buf,X_OK))
        return ic_process_arg((IcStr){.data=buf,.len=(int)n},1);
    }
    p=end ? end+1 : NULL;
  }
  return -1;
}
// The database and reports live under a private invocation directory.
#include <ftw.h>
static int remove_scan_file(const char *name,const struct stat *st,int type,struct FTW *pos) {
  (void)st; (void)type; (void)pos;
  return remove(name);
}
static int32_t ic_scan_temp(uint8_t *out) {
  strcpy(scan_dir,"/tmp/codexa-scan-XXXXXX");
  if(!mkdtemp(scan_dir)) { scan_dir[0]=0; return -1; }
  strcpy((char *)out,scan_dir);
  return (int)strlen(scan_dir);
}
static int32_t ic_scan_close(void) {
  if(!scan_dir[0]) return -1;
  int rc=nftw(scan_dir,remove_scan_file,16,FTW_PHYS|FTW_DEPTH|FTW_MOUNT);
  scan_dir[0]=0;
  return rc;
}
static int32_t ic_is_dir(IcStr path) {
  char buf[4096];
  struct stat st;
  return !host_path(path,buf,sizeof buf) && !lstat(buf,&st) && S_ISDIR(st.st_mode);
}
