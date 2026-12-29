// One trusted, explicitly selected server per document. Use a private duplex
// socket so a stalled server cannot block stdin or corrupt the MCP stream.
static pid_t language_pid;
static int language_fd;
static int64_t language_deadline;
static int32_t ic_stdio_open(IcStr root,int32_t ms) {
  char dir[4096];
  int fds[2];
  if(!command_count || command_buf[0]!='/' || host_path(root,dir,sizeof dir) ||
     socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,fds)) return -1;
  language_deadline=monotonic_ms()+ms;
  language_pid=fork();
  if(!language_pid) {
    int nullfd=open("/dev/null",O_WRONLY|O_CLOEXEC);
    if(setpgid(0,0) || chdir(dir) || dup2(fds[1],0)<0 ||
       dup2(fds[1],1)<0 || dup2(nullfd,2)<0) _exit(126);
    close_range(3,~0U,0);
    char *env[4]={0};
    int n=0;
    for(char **v=environ;*v && n<3;v++)
      if(!strncmp(*v,"PATH=",5)||!strncmp(*v,"LANG=",5)||!strncmp(*v,"HOME=",5)) env[n++]=*v;
    execve(command_buf,command_argv,env);
    _exit(127);
  }
  close(fds[1]);
  if(language_pid<0) {close(fds[0]);return -1;}
  setpgid(language_pid,language_pid);
  language_fd=fds[0];
  return 0;
}
static void ic_stdio_close(void) {
  close(language_fd);
  kill(-language_pid,SIGKILL);
  kill(language_pid,SIGKILL);
  while(waitpid(language_pid,NULL,0)<0 && errno==EINTR) {}
}
static int server_transfer(void *ptr,int len,int sending) {
  struct pollfd p={.fd=language_fd,.events=sending?POLLOUT:POLLIN};
  while(len>0) {
    int64_t remaining=language_deadline-monotonic_ms();
    if(remaining<=0 || poll(&p,1,remaining)<=0) return -1;
    ssize_t k=sending ? send(language_fd,ptr,len,MSG_DONTWAIT|MSG_NOSIGNAL)
                      : recv(language_fd,ptr,len,MSG_DONTWAIT);
    if(k<=0) return -1;
    ptr=(uint8_t*)ptr+k;
    len-=k;
  }
  return 0;
}
static int32_t ic_send_frame(IcStr packet) {
  char header[64];
  int n=snprintf(header,sizeof header,"Content-Length: %d\r\n\r\n",(int)packet.len);
  return server_transfer(header,n,1)||server_transfer((void*)packet.data,packet.len,1);
}
static int32_t ic_read_frame(uint8_t *dst,int32_t cap) {
  char line[2048];
  long size=0;
  for(int i=0;i<16;i++) {
    int j=0;
    do {
      if(j>=sizeof line-1 || server_transfer(line+j,1,0)) return -1;
    } while(line[j++]!='\n');
    line[j]=0;
    if(!strcmp(line,"\r\n")) return size>0 && !server_transfer(dst,size,0)?size:-1;
    if(!strncasecmp(line,"Content-Length:",15)) {
      char *end;
      if(size) return -1;
      size=strtol(line+15,&end,10);
      if(strcmp(end,"\r\n") || size<1 || size>=cap) return -1;
    }
  }
  return -1;
}
// LSP discovery shares the argument builder with the local embedding worker.
// Restore both the bytes and argv pointers on every LSP exit path.
static char prior_command[sizeof command_buf], *prior_argv[66];
static int prior_count,prior_bytes;
static void ic_save_tool(void) {
  prior_bytes=command_bytes;
  prior_count=command_count;
  memcpy(prior_command,command_buf,command_bytes);
  memcpy(prior_argv,command_argv,sizeof command_argv);
}
static void ic_restore_tool(void) {
  command_bytes=prior_bytes;
  command_count=prior_count;
  memcpy(command_buf,prior_command,prior_bytes);
  memcpy(command_argv,prior_argv,sizeof command_argv);
}
