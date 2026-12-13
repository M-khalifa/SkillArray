// Fixed allowlist for public event templates. Only these words (any letter case, or identifiers made only of
// them) can appear in the default digest. Ordinary operational vocabulary only: no names, no product codes.
const LIST = `
a an the and or but not no nor of to in on at by for from with without within into onto over under after before
during while when where which who whom whose what why how than then that this these those there here it its is are
was were be been being am do does did done doing has have had having can could should would will shall may might must
as if else so such only also just still yet already again ever never always often sometimes all any some none each
every both either neither other another same more most less least many much few several own very too quite rather
about above below between among through throughout across along around against toward towards up down out off via per
upon until since because unless though although whether i we you he she they me us him her them my our your his their
one two three four five first second third last next previous prior new old now later earlier soon yes ok okay
get got set put let make made take took give gave go went gone come came see seen use used using uses need needs needed
try tried tries trying retry retrying retried retries attempt attempts attempted again
connect connected connecting connection connections connector disconnect disconnected disconnecting reconnect reconnected
reconnecting fail failed failing fails failure failures error errors err succeed succeeded success successful successfully
start started starting starts stop stopped stopping stops restart restarted restarting shutdown shutting boot booted
run running ran runs runner execute executed executing execution executor load loaded loading loader unload unloaded
save saved saving read reading reads write writing written wrote writes open opened opening opens close closed closing closes
create created creating creates delete deleted deleting deletes remove removed removing add added adding update updated
updating updates insert inserted inserting select selected query queries queried send sent sending receive received
receiving request requests requested response responses respond responded reply replied process processed processing
processor handle handled handling handler handlers parse parsed parsing parser serialize serialized serialization
deserialize deserialized decode decoded decoding decoder encode encoded encoding encoder encrypt encrypted decrypt
decrypted compress compressed decompress validate validated validating validation validator invalid valid verify verified
verification check checked checking checks found find missing exist exists existing exists allowed allow deny denied
refused refuse reject rejected rejecting accept accepted accepting timeout timeouts timed time times expired expire expires
expiring expiry exceeded exceeds exceed limit limits limited reached reach unavailable available ready busy full empty null
nil undefined unknown unexpected expected unsupported supported deprecated disabled enabled enable disable lost drop dropped
dropping abort aborted aborting cancel cancelled canceled cancelling crash crashed panic hang hung killed kill terminated
terminate terminating exit exited exiting code codes status state states wait waiting waited block blocked blocking lock
locked locking unlock unlocked deadlock schedule scheduled scheduler job jobs task tasks worker workers thread threads pool
pools queue queues queued message messages event events batch batches backup backups restore restored sync synced
synchronize synchronized replicate replicated replication replica replicas primary secondary leader follower cluster
clusters node nodes host hosts hostname server servers client clients service services api apis endpoint endpoints route
routes router routing gateway proxy upstream downstream backend frontend database databases db table tables row rows
column columns index indexes record records schema schemas migration migrations transaction transactions commit committed
rollback constraint constraints violation violates violated duplicate unique foreign key file files directory directories
folder folders path paths disk disks storage volume volumes mount mounted unmounted space memory heap stack cpu network
networks socket sockets port ports address addresses dns resolve resolved resolving resolution certificate certificates
cert certs tls ssl handshake http https rest get post put patch head options method methods url uri urls status header
headers body payload content json xml yaml csv html text binary format formats formatted malformed corrupt corrupted
checksum mismatch size sizes length bytes byte kb mb gb tb buffer buffers overflow underflow bounds range array list lists
map maps object objects value values field fields type types class classes instance instances function functions call
calls called calling invoke invoked invocation return returned returns result results output input inputs argument
arguments parameter parameters param params config configs configuration configured settings setting option options
property properties environment env variable variables user users username account accounts admin root guest group groups
role roles permission permissions access forbidden unauthorized unauthenticated authenticated authentication login logout
logged logging logger log logs sign signed signing email mail notification notifications notify alert alerts warning
warnings warn info debug trace notice fatal critical crit severe health healthy unhealthy probe probes liveness readiness
metrics metric monitor monitoring cache caches cached miss missed hit evict evicted eviction flush flushed pipeline
pipelines stage stages step steps phase build builds deploy deployed deployment release version versions upgrade upgraded
downgrade install installed package packages module modules plugin plugins library libraries dependency dependencies
import imported export exported order orders payment payments charge charged card cards declined invoice invoices
customer customers product products cart checkout price prices amount balance transfer refund item items inventory stock
shipping shipment delivery report reports page pages view views render rendered rendering template templates upload
uploaded uploading download downloaded downloading image images video stream streams streaming topic topics partition
partitions offset offsets consumer consumers producer producers broker brokers subscription subscriber publish published
kafka redis postgres postgresql mysql mongo mongodb elasticsearch rabbitmq nginx apache tomcat docker kubernetes pod pods
container containers registry java lang util io net sql javax python node js npm org com springframework spring hibernate
jdbc exception exceptions throwable runtime illegal argument pointer number arithmetic cast such element operation
concurrent concurrency modification interrupted end eof attribute name names zero division recursion assertion iteration
implemented unicode reset peer broken pipe os main app application apps web www worker daemon cron batch session
interface implementation abstract static final public private protected internal external local remote global default
current target source destination origin internal invalidated stale fresh dirty clean pending complete completed
completion incomplete partial partially total count counts counter max min maximum minimum average limit threshold rate
rates quota quotas throttle throttled throttling backoff retryable transient permanent temporary fatal recoverable
unrecoverable degraded outage incident maintenance migration migrate migrated rebalance rebalancing election elected
heartbeat heartbeats ping pong latency slow fast long short high low large small big huge tiny too many few
overloaded overload capacity utilization usage used free allocate allocated allocation release released leak leaked
garbage collector gc pause paused resume resumed resuming suspended suspend sleep sleeping awake idle active inactive
alive dead die died dying zombie orphan orphaned child parent children signal signals interrupt sigterm sigkill segfault
segmentation fault core dump dumped assert asserted condition conditions rule rules policy policies match matched matching
pattern patterns regex expression expressions syntax token
filter filters filtered sort sorted order ordered group grouped aggregate aggregated join joined merge merged split
chunk chunks part parts piece segment segments block blocks page paged pagination cursor scroll search searched searching
lookup lookups find found fetch fetched fetching pull pulled push pushed pushing poll polled polling watch watched watching
listen listening listener listeners bind bound binding unbound attach attached detach detached register registered
unregistered deregistered subscribe subscribed unsubscribe notified emit emitted dispatch dispatched dispatching route
forward forwarded redirect redirected redirecting rewrite proxying tunnel encrypt certificate verify chain trust trusted
untrusted expired revoked self signed issuer subject handshake cipher protocol protocols version negotiation negotiated
upgrade downgrade compatible incompatible mismatch mismatched conflict conflicts conflicting collision race condition
retrying deadline deadlines exhausted exhaust saturated starvation contention wait timeout cancelled interrupted
gateway bad internal unavailable conflict gone precondition entity unprocessable teapot payload large uri too long
method allowed acceptable required requires require requirement optional mandatory missing extra unknown unrecognized
unrecognised illegal disallowed prohibited blacklisted whitelisted allowlisted denylisted banned suspended
memory disk inode inodes descriptor descriptors handle handles fd quota mount readonly read-only writable permission
owner owners ownership chmod chown executable binary script scripts shell command commands cmd arguments flag flags
character characters string strings integer integers int long float double decimal boolean bool char byte bytes
date dates datetime timestamp timestamps timezone zone zones clock clocks skew drift offset utc gmt day days hour hours
minute minutes second seconds ms millisecond milliseconds microseconds nanoseconds week weeks month months year years
today yesterday tomorrow morning night daily hourly weekly monthly nightly periodic interval intervals period window
windows duration elapsed took
monday tuesday wednesday thursday friday saturday sunday january february march april may june july august
september october november december jan feb mar apr jun jul aug sep sept oct nov dec
true false off on yes enabled none unset blank whitespace newline line lines column columns row offset position char
encoding utf ascii charset locale language translation
request response client server upstream health ready live started stopped exited
warn notice emerg emergency alert panic critical
cause reason reasons
late boom recent burst sparse plain rare bracketed data different leap activity lowest common cut readable stay
anomaly unclassified capped noise totally midnight flagged non gap exporter billing ratio tick ordinary cap detects
shows tail steady noisy flood early unusual prints quiet detected ignored lowercase gracefully apart frame
intermittent spike escalating blast radius insufficient carry marker multi once kernel growing spiky sits everywhere
broke straggler real spikes shape kept injected unreachable stampede isolated refresh single side says untimed
baseline traceback
ledger background glitch operational thing brand storm rising falling unhandled sub
test bypass cannot unable auth bearer basic sanity realm oracle sid pwd passphrase tokenizer compose prefixed separated pid relation
id ids uuid guid level levels severity priority category tag tags label labels kind
password passwords secret secrets token tokens cookie cookies credentials authorization signature pass
`;

const WORDS = new Set(LIST.split(/\s+/).map((w) => w.toLowerCase()).filter((w) => /^[a-z]{2,}$/.test(w)));

export { WORDS };
