// A single, bounded, loopback-only stream. Protocol handling lives in transport.ic.
#include <netinet/in.h>
#include <sys/socket.h>
#include <time.h>
#include <poll.h>
static int listener=-1, peer_fd=-1;
static int64_t monotonic_millis(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC,&t);
  return t.tv_sec*1000 + t.tv_nsec/1000000;
}
static int64_t peer_deadline;
static int32_t ic_listen_local(int32_t port,int32_t v6) {
  struct sockaddr_in a = {.sin_family=AF_INET,.sin_addr.s_addr=htonl(INADDR_LOOPBACK),.sin_port=htons(port)};
  struct sockaddr_in6 b = {.sin6_family=AF_INET6,.sin6_addr=IN6ADDR_LOOPBACK_INIT,.sin6_port=htons(port)};
  struct sockaddr *p = v6 ? (struct sockaddr *)&b : (struct sockaddr *)&a;
  socklen_t n = v6 ? sizeof b : sizeof a;
  listener=socket(v6 ? AF_INET6 : AF_INET,SOCK_STREAM|SOCK_CLOEXEC,0);
  int on=1;
  if(listener<0 || setsockopt(listener,SOL_SOCKET,SO_REUSEADDR,&on,sizeof on) ||
     bind(listener,p,n) || listen(listener,16) || getsockname(listener,p,&n)) return -1;
  return ntohs(v6 ? b.sin6_port : a.sin_port);
}
static int32_t ic_accept_local(void) {
  do { peer_fd=accept(listener,NULL,NULL); } while(peer_fd<0 && errno==EINTR);
  if(peer_fd<0) return -1;
  fcntl(peer_fd,F_SETFD,FD_CLOEXEC);
  peer_deadline=monotonic_millis()+5000;
  return 0;
}
static int32_t ic_receive(uint8_t *dst,int32_t offset,int32_t cap) {
  struct pollfd f={.fd=peer_fd,.events=POLLIN};
  int64_t left=peer_deadline-monotonic_millis();
  if(offset<0 || offset>=cap || left<=0 || poll(&f,1,(int)left)<=0) return -1;
  return (int32_t)recv(peer_fd,dst+offset,cap-offset,MSG_DONTWAIT);
}
static int32_t ic_transmit(IcStr s) {
  int done=0;
  int64_t until=monotonic_millis()+5000;
  while(done<s.len) {
    int64_t left=until-monotonic_millis();
    struct pollfd f={.fd=peer_fd,.events=POLLOUT};
    if(left<=0 || poll(&f,1,(int)left)<=0) return -1;
    ssize_t n=send(peer_fd,s.data+done,s.len-done,MSG_NOSIGNAL|MSG_DONTWAIT);
    if(n<=0) return -1;
    done+=(int)n;
  }
  return 0;
}
static void ic_disconnect(void) {
  shutdown(peer_fd,SHUT_WR);
  char buf[4096];
  for(int i=0;i<20 && recv(peer_fd,buf,sizeof buf,MSG_DONTWAIT)>0;i++) {}
  close(peer_fd); peer_fd=-1;
}
