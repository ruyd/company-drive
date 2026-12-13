// Company Drive Admin: sets up or updates a Company Drive on the person's own Cloudflare account.
//
// One small program, nothing to install. It serves the setup wizard's page on this computer (127.0.0.1) and opens
// it in the browser. The person signs in with a Cloudflare API token made on their own account; the token and
// any storage key they paste stay in memory and go only to Cloudflare or their storage provider. The drive
// itself (its Worker, web app and database migrations) is built into this program: see prepare.sh.
//
//	company-drive-admin                     open the wizard
//	company-drive-admin --key-file F        read a storage key from an env file (B2: S3_ACCESS_KEY_ID /
//	                                        S3_SECRET_ACCESS_KEY, R2: R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)
//	company-drive-admin --token-file F      read the Cloudflare API token from a file instead of pasting it
//	company-drive-admin --no-open           print the link, don't open the browser
//	company-drive-admin --port N            use this port (default: any free one)
package main

import (
	"bufio"
	"crypto/rand"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

//go:embed payload
var payload embed.FS

// The token template: Cloudflare's token page with the drive's permissions filled in (the person still
// chooses the account and clicks Create). Nothing of ours is involved.
// For R2 it may also make account API tokens, so setup can make the drive's own R2 key, limited to its bucket.
const drivePermissions = `{"key":"workers_scripts","type":"edit"},{"key":"d1","type":"edit"},{"key":"workers_r2","type":"edit"},{"key":"account_settings","type":"read"}`

func tokenLink(extra string) string {
	return "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=" + url.QueryEscape("["+drivePermissions+extra+"]") +
		"&accountId=*&zoneId=all&name=" + url.QueryEscape("Company Drive Admin")
}

var tokenURL = tokenLink("")
var tokenURLR2 = tokenLink(`,{"key":"account_api_tokens","type":"edit"}`)

type key struct {
	KeyID    string
	Key      string
	APIToken string
	Account  bool // APIToken is the sign-in token: it makes account-owned tokens
	FromFile bool
}

var (
	mu      sync.Mutex
	session struct {
		cf         *CF
		account    Account
		pending    string // a token that reaches several accounts, waiting for the person's choice
		accounts   []Account
		r2Group    string // set when the sign-in token may make account tokens: the R2 object permission's id
		key        *key
		r2File     *key
		inspection map[string]any
		run        *Run
	}
	pageToken string
	port      int
)

func randomHex(n int) string { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }
func randomB64(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
func or(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

func slug(s string) string {
	s = strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(s), "-"), "-")
	if len(s) > 40 {
		s = strings.TrimRight(s[:40], "-")
	}
	return or(s, "drive")
}

func readEnvFile(name string) map[string]string {
	f, err := os.Open(name)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Can’t read", name+":", err)
		os.Exit(1)
	}
	defer f.Close()
	re := regexp.MustCompile(`^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$`)
	vars := map[string]string{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if m := re.FindStringSubmatch(sc.Text()); m != nil {
			vars[m[1]] = strings.Trim(m[2], `"'`)
		}
	}
	return vars
}

func main() {
	keyFile := flag.String("key-file", "", "read a storage key from this env file")
	tokenFile := flag.String("token-file", "", "read the Cloudflare API token from this file")
	noOpen := flag.Bool("no-open", false, "don't open the browser")
	portFlag := flag.Int("port", 0, "port on 127.0.0.1 (default: any free one)")
	flag.Parse()
	checkLatestAdmin()
	if *keyFile != "" {
		v := readEnvFile(*keyFile)
		if v["S3_ACCESS_KEY_ID"] != "" && v["S3_SECRET_ACCESS_KEY"] != "" {
			session.key = &key{KeyID: v["S3_ACCESS_KEY_ID"], Key: v["S3_SECRET_ACCESS_KEY"], FromFile: true}
		}
		if v["R2_ACCESS_KEY_ID"] != "" && v["R2_SECRET_ACCESS_KEY"] != "" {
			session.r2File = &key{KeyID: v["R2_ACCESS_KEY_ID"], Key: v["R2_SECRET_ACCESS_KEY"]}
		}
	}
	if *tokenFile != "" {
		b, err := os.ReadFile(*tokenFile)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Can’t read", *tokenFile+":", err)
			os.Exit(1)
		}
		if _, err := signIn(strings.TrimSpace(string(b)), ""); err != nil {
			fmt.Fprintln(os.Stderr, "Cloudflare token from", *tokenFile+":", err)
			os.Exit(1)
		}
	}

	pageToken = randomB64(18)
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *portFlag))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	port = ln.Addr().(*net.TCPAddr).Port
	link := fmt.Sprintf("http://127.0.0.1:%d/#%s", port, pageToken)
	opened := "Open the wizard in your browser:"
	if !*noOpen {
		openBrowser(link)
		opened = "The wizard is open in your browser. If it isn’t, open:"
	}
	fmt.Printf("Company Drive Admin %s\n\n%s\n  %s\n\nKeep this window open until setup is done. Closing it ends the wizard.\n", payloadText("version.txt"), opened, link)
	fmt.Fprintln(os.Stderr, http.Serve(ln, http.HandlerFunc(handle)))
}

func openBrowser(link string) {
	switch runtime.GOOS {
	case "windows":
		exec.Command("rundll32", "url.dll,FileProtocolHandler", link).Start()
	case "darwin":
		exec.Command("open", link).Start()
	default:
		exec.Command("xdg-open", link).Start()
	}
}

// ---------- Cloudflare sign-in ----------

func who() map[string]any {
	w := map[string]any{"method": "token", "tokenUrl": tokenURL, "tokenUrlR2": tokenURLR2, "loggedIn": session.cf != nil}
	if session.cf != nil {
		w["accountId"], w["accountName"], w["canMakeR2Keys"] = session.account.ID, session.account.Name, session.r2Group != ""
	} else if session.pending != "" {
		w["accounts"] = session.accounts
	}
	return w
}

// signIn checks a token: the accounts it reaches, then what it may do there. Several accounts and no choice yet:
// it waits for one (accounts in the answer).
func signIn(token, accountID string) (map[string]any, error) {
	if token == "" {
		return nil, errors.New("Paste the token Cloudflare showed you.")
	}
	c := &CF{token: token}
	accounts, err := c.Accounts()
	var ae *APIError
	if errors.As(err, &ae) && (ae.Status == 400 || ae.Status == 401 || ae.Status == 403) {
		return nil, errors.New("Cloudflare doesn’t recognise this token. Check it was copied whole.")
	}
	if err != nil {
		return nil, err
	}
	if len(accounts) == 0 {
		return nil, errors.New("This token can’t reach any Cloudflare account. Make it with the link above, and under Account Resources include your account.")
	}
	var acc *Account
	for i := range accounts {
		if accounts[i].ID == accountID || (accountID == "" && len(accounts) == 1) {
			acc = &accounts[i]
		}
	}
	if acc == nil {
		session.pending, session.accounts = token, accounts
		return who(), nil
	}
	c.account = acc.ID
	// what it may do: run the drive (Workers), its database (D1) and R2 buckets
	var missing []string
	if err := c.get(c.acc("/workers/scripts"), nil); err != nil {
		missing = append(missing, "Workers Scripts: Edit")
	}
	if err := c.get(c.acc("/d1/database?per_page=1"), nil); err != nil {
		missing = append(missing, "D1: Edit")
	}
	if err := c.get(c.acc("/r2/buckets?per_page=1"), nil); err != nil {
		var ae *APIError
		// an account that never turned R2 on answers differently; only a refusal means the permission is missing
		if errors.As(err, &ae) && (ae.Status == 401 || ae.Status == 403) {
			missing = append(missing, "Workers R2 Storage: Edit")
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("This token can’t do everything the drive needs on “%s”. Missing: %s. Make a new one with the link above.", acc.Name, strings.Join(missing, ", "))
	}
	// whether it may also make account tokens (the R2 link adds that): then it makes the drive's R2 key itself
	session.r2Group = ""
	var groups []struct{ ID, Name string }
	if c.get(c.acc("/tokens/permission_groups"), &groups) == nil {
		for _, g := range groups {
			if g.Name == "Workers R2 Storage Bucket Item Write" {
				session.r2Group = g.ID
			}
		}
	}
	session.cf, session.account, session.pending, session.accounts = c, *acc, "", nil
	return who(), nil
}

// ---------- the setup run (same shape as setup/server.mjs, which the page also talks to) ----------

type Step struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Status string `json:"status"`
	Detail string `json:"detail"`
	Fix    any    `json:"fix,omitempty"`
}

type Run struct {
	Steps  []*Step        `json:"steps"`
	Done   bool           `json:"done"`
	Failed bool           `json:"failed"`
	Error  string         `json:"error,omitempty"`
	Update bool           `json:"update,omitempty"`
	Result map[string]any `json:"result"`
}

func newRun(labels [][2]string) *Run {
	r := &Run{}
	for _, l := range labels {
		r.Steps = append(r.Steps, &Step{ID: l[0], Label: l[1], Status: "pending"})
	}
	return r
}

// step runs one step; a returned string becomes its detail. The step may set its own status ("action").
func (r *Run) step(id string, fn func(s *Step) (string, error)) {
	var s *Step
	for _, x := range r.Steps {
		if x.ID == id {
			s = x
		}
	}
	mu.Lock()
	s.Status = "running"
	mu.Unlock()
	detail, err := fn(s)
	mu.Lock()
	defer mu.Unlock()
	if err != nil {
		s.Status, s.Detail = "failed", err.Error()
		panic(runFailed{err})
	}
	if s.Status == "running" {
		s.Status = "done"
	}
	s.Detail = detail
}

type runFailed struct{ err error }

// finish ends a run: a failed step stops it, the pasted storage key is forgotten either way.
func (r *Run) finish(forgetKey bool) {
	p := recover()
	mu.Lock()
	defer mu.Unlock()
	if p != nil {
		f, ok := p.(runFailed)
		if !ok {
			f = runFailed{fmt.Errorf("%v", p)}
		}
		r.Failed, r.Error = true, f.err.Error()
	}
	r.Done = true
	if forgetKey {
		session.key, session.inspection = nil, nil
	}
}

type driveOpts struct {
	DriveName, Worker, Email, Bucket string
	VersionDays                      int
}

func storageInfo(keyID, scope string, rules, cors bool) string {
	end := keyID
	if len(end) > 4 {
		end = end[len(end)-4:]
	}
	b, _ := json.Marshal(map[string]any{"scope": scope, "keyEnd": end, "setAt": time.Now().UTC().Format(time.RFC3339), "rules": rules, "cors": cors})
	return string(b)
}

func signedInAs(c *CF) (string, error) {
	if c == nil {
		return "", errors.New("Not signed in to Cloudflare. Sign in and try again.")
	}
	return "Signed in to “" + session.account.Name + "”.", nil
}

func driveURL(c *CF, worker string) (string, error) {
	sub, err := c.Subdomain(slug(session.account.Name))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("https://%s.%s.workers.dev", worker, sub), nil
}

func runSetup(o driveOpts) {
	ins, k, c := session.inspection, session.key, session.cf
	if ins["provider"] == "r2" {
		runR2Setup(o, ins, k, c)
		return
	}
	full := ins["kind"] == "full"
	insBucket, _ := ins["bucket"].(map[string]string)
	canFix, _ := ins["canFixBucket"].(bool)
	bucketLabel := "Check the bucket “" + insBucket["name"] + "”"
	if full {
		bucketLabel = "Create the private bucket “" + o.Bucket + "” with its cleanup rules"
	}
	keyLabel := "Use your key (limited to this bucket)"
	if full {
		keyLabel = "Make a key that can reach only this bucket"
	}
	r := newRun([][2]string{
		{"cloudflare", "Check your Cloudflare sign-in"}, {"bucket", bucketLabel}, {"database", "Create the drive’s database"},
		{"tables", "Set up the database tables"}, {"deploy", "Put the drive online"}, {"cors", "Allow uploads from the drive’s address"},
		{"key", keyLabel}, {"secrets", "Store the key safely on Cloudflare"}, {"check", "Check the drive works"},
	})
	session.run = r
	go func() {
		defer r.finish(true)
		var (
			auth                      *B2
			bucket                    *b2Bucket
			db                        Database
			driveURLs                 string
			keyID, keySecret, admin   string
			rulesMissing, corsMissing bool
		)
		r.step("cloudflare", func(*Step) (string, error) {
			var err error
			if auth, err = b2Authorize(k.KeyID, k.Key); err != nil {
				return "", err
			}
			return signedInAs(c)
		})
		r.step("bucket", func(s *Step) (string, error) {
			var err error
			if full {
				if bucket, err = auth.FindBucket(o.Bucket); err != nil {
					return "", err
				}
				if bucket != nil {
					return "It was already there; kept it and its files.", nil
				}
				bucket, err = auth.CreateBucket(o.Bucket, o.VersionDays)
				return "Created, private.", err
			}
			if bucket, err = auth.FindBucket(insBucket["name"]); err != nil || bucket == nil {
				return "", or2(err, "couldn’t find the bucket")
			}
			st := b2State(bucket, o.VersionDays, nil)
			if len(st.MissingRules) > 0 || !st.Private {
				if canFix {
					return "Added the missing cleanup rules.", auth.UpdateBucket(bucket, o.VersionDays, nil)
				}
				mu.Lock()
				s.Status, rulesMissing = "action", true
				s.Fix = map[string]any{"kind": "lifecycle", "private": st.Private, "rules": b2Lifecycle(o.VersionDays)}
				mu.Unlock()
				if st.Private {
					return "This bucket is missing cleanup rules: deleted and replaced files would be kept and billed forever. Add the rules below in the Backblaze console (Bucket Settings → Lifecycle Settings → custom rules).", nil
				}
				return "This bucket is public: anyone could read its files. Make it private in the Backblaze console, and add the cleanup rules below.", nil
			}
			return "Private, cleanup rules in place.", nil
		})
		r.step("database", func(*Step) (string, error) {
			var err error
			if db, err = c.EnsureDatabase(o.Worker + "-db"); err != nil {
				return "", err
			}
			return created(db.Created), nil
		})
		r.step("tables", func(*Step) (string, error) { _, err := c.Migrate(db.ID); return "Done.", err })
		r.step("deploy", func(*Step) (string, error) {
			st := storage{Bucket: bucket.BucketName, Endpoint: ins["endpoint"].(string), Region: ins["region"].(string), Prices: "b2"}
			if err := c.Deploy(o.Worker, newDriveBindings(o, session.account.ID, db, st)); err != nil {
				return "", err
			}
			var err error
			driveURLs, err = driveURL(c, o.Worker)
			return driveURLs, err
		})
		r.step("cors", func(s *Step) (string, error) {
			bk, err := auth.FindBucket(bucket.BucketName)
			if err != nil {
				return "", err
			}
			st := b2State(bk, o.VersionDays, []string{driveURLs})
			if len(st.MissingOrigins) == 0 {
				return "Already allowed.", nil
			}
			if full || canFix {
				return "Uploads allowed from " + driveURLs + " only.", auth.UpdateBucket(bk, o.VersionDays, []string{driveURLs})
			}
			mu.Lock()
			s.Status, corsMissing = "action", true
			s.Fix = map[string]any{"kind": "cors", "rules": b2Cors([]string{driveURLs})}
			mu.Unlock()
			return "Browsers can’t upload to this bucket yet. In the Backblaze console: Bucket Settings → CORS Rules → custom rules, paste the rule below. The Mac app works without it.", nil
		})
		r.step("key", func(*Step) (string, error) {
			if !full {
				keyID, keySecret = k.KeyID, k.Key
				return "Your key is already limited to this bucket.", nil
			}
			var err error
			keyID, keySecret, err = auth.CreateDriveKey(bucket, o.Worker+"-drive")
			return "It can list, read, save and delete files in this bucket, nothing else.", err
		})
		r.step("secrets", func(*Step) (string, error) {
			admin = "k_" + randomB64(24)
			tokens, _ := json.Marshal(map[string]string{admin: o.Email})
			return secretsStored(), c.PutSecrets(o.Worker, map[string]string{
				"S3_ACCESS_KEY_ID": keyID, "S3_SECRET_ACCESS_KEY": keySecret, "DEV_TOKENS": string(tokens),
				"STORAGE_INFO": storageInfo(keyID, "bucket", !rulesMissing, !corsMissing),
			})
		})
		r.step("check", func(*Step) (string, error) { return checkDrive(driveURLs, admin, o.DriveName) })
		mu.Lock()
		r.Result = map[string]any{"url": driveURLs, "adminKey": admin, "email": o.Email, "full": full, "provider": "b2", "fromFile": k.FromFile, "tokenSignIn": true}
		mu.Unlock()
	}()
}

func runR2Setup(o driveOpts, ins map[string]any, k *key, c *CF) {
	kind, _ := ins["kind"].(string) // full | bucket | broad
	bucket := o.Bucket
	if b, ok := ins["bucket"].(map[string]string); ok {
		bucket = b["name"]
	} else if m, ok := ins["bucketMissing"].(string); ok {
		bucket = m
	}
	bucketLabel := "Create the private bucket “" + bucket + "” with its cleanup rules"
	keyLabel := "Use your key"
	switch kind {
	case "bucket":
		bucketLabel, keyLabel = "Set up the bucket “"+bucket+"” with its cleanup rules", "Use your key (limited to this bucket)"
	case "full":
		keyLabel = "Make a key that can reach only this bucket"
	}
	r := newRun([][2]string{
		{"cloudflare", "Check your Cloudflare sign-in"}, {"bucket", bucketLabel}, {"database", "Create the drive’s database"},
		{"tables", "Set up the database tables"}, {"deploy", "Put the drive online"}, {"cors", "Allow uploads from the drive’s address"},
		{"key", keyLabel}, {"secrets", "Store the key safely on Cloudflare"}, {"check", "Check the drive works"},
	})
	session.run = r
	go func() {
		defer r.finish(true)
		var (
			db                      Database
			driveURLs               string
			keyID, keySecret, admin string
		)
		r.step("cloudflare", func(*Step) (string, error) {
			if c != nil && ins["accountId"] != c.account {
				return "", errors.New("The key is for a different Cloudflare account than the one you’re signed in to.")
			}
			return signedInAs(c)
		})
		r.step("bucket", func(*Step) (string, error) {
			made, err := c.CreateBucket(bucket)
			if err != nil {
				return "", err
			}
			if err := c.SetLifecycle(bucket, o.VersionDays); err != nil {
				return "", err
			}
			first := "It was already there; kept it and its files."
			if made {
				first = "Created (R2 buckets are private)."
			}
			return fmt.Sprintf("%s Old versions go after %d days, shared copies after 31, unfinished uploads after 1.", first, o.VersionDays), nil
		})
		r.step("database", func(*Step) (string, error) {
			var err error
			if db, err = c.EnsureDatabase(o.Worker + "-db"); err != nil {
				return "", err
			}
			return created(db.Created), nil
		})
		r.step("tables", func(*Step) (string, error) { _, err := c.Migrate(db.ID); return "Done.", err })
		r.step("deploy", func(*Step) (string, error) {
			if err := c.Deploy(o.Worker, newDriveBindings(o, session.account.ID, db, storage{R2: true, Bucket: bucket, Prices: "r2"})); err != nil {
				return "", err
			}
			var err error
			driveURLs, err = driveURL(c, o.Worker)
			return driveURLs, err
		})
		r.step("cors", func(*Step) (string, error) {
			return "Uploads allowed from " + driveURLs + " only.", c.SetCors(bucket, []string{driveURLs})
		})
		r.step("key", func(*Step) (string, error) {
			if kind == "full" {
				var err error
				keyID, keySecret, err = r2CreateDriveKey(k.APIToken, k.Account, c.account, ins["permissionGroup"].(string), bucket, o.Worker+" drive")
				return "It can list, read, save and delete files in this bucket, nothing else.", err
			}
			keyID, keySecret = k.KeyID, k.Key
			if kind == "bucket" {
				return "Your key is already limited to this bucket.", nil
			}
			return "Your key reaches every bucket on the account. It works; a key limited to this bucket would be safer.", nil
		})
		r.step("secrets", func(*Step) (string, error) {
			admin = "k_" + randomB64(24)
			tokens, _ := json.Marshal(map[string]string{admin: o.Email})
			scope := "bucket"
			if kind == "broad" {
				scope = "broad"
			}
			return secretsStored(), c.PutSecrets(o.Worker, map[string]string{
				"R2_ACCESS_KEY_ID": keyID, "R2_SECRET_ACCESS_KEY": keySecret, "DEV_TOKENS": string(tokens),
				"STORAGE_INFO": storageInfo(keyID, scope, true, true),
			})
		})
		r.step("check", func(*Step) (string, error) { return checkDrive(driveURLs, admin, o.DriveName) })
		mu.Lock()
		r.Result = map[string]any{"url": driveURLs, "adminKey": admin, "email": o.Email, "full": kind == "full", "provider": "r2", "fromFile": false, "tokenSignIn": true}
		mu.Unlock()
	}()
}

func created(made bool) string {
	if made {
		return "Created."
	}
	return "It was already there; kept it."
}

func secretsStored() string {
	return "Stored as Worker secrets: the drive can use them, nobody can read them back."
}

func or2(err error, msg string) error {
	if err != nil {
		return err
	}
	return errors.New(msg)
}

// ---------- updating a drive that is already online ----------

// The drive's settings come from Cloudflare (its bindings), then the release's tables and code go online.
// Keys and files aren't touched.
func runUpdate(worker string) {
	to := payloadText("version.txt")
	c := session.cf
	r := newRun([][2]string{
		{"cloudflare", "Check your Cloudflare sign-in"}, {"config", "Read the drive’s settings from Cloudflare"},
		{"tables", "Update the database tables"}, {"deploy", "Put version " + to + " online"},
		{"check", "Check the drive answers with the new version"},
	})
	r.Update = true
	session.run = r
	go func() {
		defer r.finish(false)
		var (
			bindings     []Binding
			db, url, nam string
		)
		r.step("cloudflare", func(*Step) (string, error) { return signedInAs(c) })
		r.step("config", func(*Step) (string, error) {
			s, err := c.ScriptSettings(worker)
			if err != nil {
				return "", err
			}
			if s == nil || !IsDrive(s.Bindings) {
				return "", fmt.Errorf("“%s” isn’t a drive.", worker)
			}
			bindings, db = liveBindings(s)
			return "Name, database and storage as they are (keys stay on Cloudflare).", nil
		})
		r.step("tables", func(*Step) (string, error) {
			n, err := c.Migrate(db)
			if n == 0 && err == nil {
				return "Already up to date.", nil
			}
			return fmt.Sprintf("Applied %d.", n), err
		})
		r.step("deploy", func(*Step) (string, error) {
			if err := c.Deploy(worker, bindings); err != nil {
				return "", err
			}
			var err error
			url, err = driveURL(c, worker)
			return url, err
		})
		r.step("check", func(*Step) (string, error) {
			// a fresh deploy can take a few seconds to reach every Cloudflare location
			got := ""
			for i := 0; i < 16; i++ {
				var b struct{ Name, Version string }
				if res, err := httpClient.Get(url + "/api/v1/branding"); err == nil {
					json.NewDecoder(res.Body).Decode(&b)
					res.Body.Close()
				}
				if b.Version == to {
					nam = b.Name
					return fmt.Sprintf("%s runs version %s.", b.Name, to), nil
				}
				got = b.Version
				time.Sleep(2 * time.Second)
			}
			return "", fmt.Errorf("The drive still answers with %s. Try again in a minute.", or(map[bool]string{true: "version " + got}[got != ""], "an older version"))
		})
		mu.Lock()
		r.Result = map[string]any{"update": true, "url": url, "name": nam, "version": to, "tokenSignIn": true}
		mu.Unlock()
	}()
}

// checkDrive signs in as the drive's first person, saves Welcome.txt and reads it back.
func checkDrive(base, adminKey, driveName string) (string, error) {
	call := func(p string, body any) (map[string]any, error) {
		method, rd := "GET", io.Reader(nil)
		if body != nil {
			b, _ := json.Marshal(body)
			method, rd = "POST", strings.NewReader(string(b))
		}
		req, _ := http.NewRequest(method, base+"/api/v1/"+p, rd)
		req.Header.Set("Authorization", "Bearer "+adminKey)
		req.Header.Set("Content-Type", "application/json")
		res, err := httpClient.Do(req)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		raw, _ := io.ReadAll(res.Body)
		if res.StatusCode >= 300 {
			return nil, fmt.Errorf("%s: %d %s", p, res.StatusCode, truncate(string(raw), 200))
		}
		var out map[string]any
		json.Unmarshal(raw, &out)
		return out, nil
	}
	// a fresh deploy and its secrets can take a few seconds to reach every Cloudflare location
	for i := 0; ; i++ {
		_, err := call("me", nil)
		if err == nil {
			break
		}
		if i >= 10 {
			return "", err
		}
		time.Sleep(3 * time.Second)
	}
	text := "Welcome to " + driveName + ".\n\nEvery save keeps the old version, and deleted files wait in the Trash.\n"
	up, err := call("upload-url", map[string]any{"path": "Welcome.txt", "size": len(text)})
	if err != nil {
		return "", err
	}
	req, _ := http.NewRequest("PUT", up["url"].(string), strings.NewReader(text))
	res, err := httpClient.Do(req)
	if err != nil {
		return "", err
	}
	res.Body.Close()
	if res.StatusCode >= 300 {
		return "", fmt.Errorf("upload to the bucket: %d", res.StatusCode)
	}
	if _, err := call("commit", map[string]any{"uploadId": up["uploadId"], "path": "Welcome.txt"}); err != nil {
		return "", err
	}
	down, err := call("download-url", map[string]any{"path": "Welcome.txt"})
	if err != nil {
		return "", err
	}
	res, err = httpClient.Get(down["url"].(string))
	if err != nil {
		return "", err
	}
	got, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if string(got) != text {
		return "", errors.New("the file read back differs from the one saved")
	}
	return "Saved and read back Welcome.txt.", nil
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n] + "…"
	}
	return s
}

// ---------- drives already on the account ----------

func listDrives(c *CF) ([]map[string]any, error) {
	names, err := c.Scripts()
	if err != nil {
		return nil, err
	}
	sub, _ := c.Subdomain("")
	var wg sync.WaitGroup
	out := make([]map[string]any, len(names))
	client := &http.Client{Timeout: 8 * time.Second}
	for i, id := range names {
		wg.Add(1)
		go func(i int, id string) {
			defer wg.Done()
			s, err := c.ScriptSettings(id)
			if err != nil || s == nil || !IsDrive(s.Bindings) {
				return
			}
			d := map[string]any{"worker": id, "name": bindingText(s.Bindings, "DRIVE_NAME"), "url": nil, "version": nil, "storage": "Backblaze B2"}
			for _, b := range s.Bindings {
				if b["type"] == "r2_bucket" {
					d["storage"] = "Cloudflare R2"
				}
			}
			if sub != "" {
				u := fmt.Sprintf("https://%s.%s.workers.dev", id, sub)
				d["url"] = u
				if res, err := client.Get(u + "/api/v1/branding"); err == nil {
					// drives from before 0.2 have no version there (or no branding at all)
					d["version"] = "older"
					var b struct{ Name, Version string }
					if res.StatusCode == 200 && json.NewDecoder(res.Body).Decode(&b) == nil {
						if b.Name != "" {
							d["name"] = b.Name
						}
						if b.Version != "" {
							d["version"] = b.Version
						}
					}
					res.Body.Close()
				}
			}
			out[i] = d
		}(i, id)
	}
	wg.Wait()
	drives := []map[string]any{}
	for _, d := range out {
		if d != nil {
			drives = append(drives, d)
		}
	}
	sort.Slice(drives, func(i, j int) bool {
		return strings.ToLower(drives[i]["name"].(string)) < strings.ToLower(drives[j]["name"].(string))
	})
	return drives, nil
}

// ---------- HTTP ----------

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func errJSON(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

var static = map[string][2]string{
	"/":          {"payload/wizard/index.html", "text/html; charset=utf-8"},
	"/wizard.js": {"payload/wizard/wizard.js", "text/javascript; charset=utf-8"},
	"/app.css":   {"payload/web/app.css", "text/css; charset=utf-8"},
}

var emailRe = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)
var workerRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
var r2BucketRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`)
var b2BucketRe = regexp.MustCompile(`^[a-z0-9-]{6,63}$`)

func handle(w http.ResponseWriter, req *http.Request) {
	if f, ok := static[req.URL.Path]; ok && req.Method == "GET" {
		b, _ := payload.ReadFile(f[0])
		w.Header().Set("Content-Type", f[1])
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:")
		w.Write(b)
		return
	}
	if !strings.HasPrefix(req.URL.Path, "/api/") {
		errJSON(w, 404, "not found")
		return
	}
	// pages from other sites can send requests to localhost: every call carries the token only this page knows
	host := req.Host
	if req.Header.Get("X-Setup-Token") != pageToken || (host != fmt.Sprintf("127.0.0.1:%d", port) && host != fmt.Sprintf("localhost:%d", port)) {
		errJSON(w, 403, "forbidden")
		return
	}
	var body map[string]any
	if req.Method == "POST" {
		json.NewDecoder(io.LimitReader(req.Body, 100_000)).Decode(&body)
	}
	str := func(k string) string { s, _ := body[k].(string); return strings.TrimSpace(s) }
	running := func() bool { return session.run != nil && !session.run.Done }

	route := req.Method + " " + req.URL.Path
	switch route {
	case "GET /api/state":
		mu.Lock()
		defer mu.Unlock()
		writeJSON(w, 200, map[string]any{"cloudflare": who(), "keyFromFile": session.key != nil && session.key.FromFile,
			"r2KeyFromFile": session.r2File != nil, "inspection": session.inspection, "running": running(), "newerAdmin": newerAdmin(), "version": payloadText("version.txt")})

	case "POST /api/cloudflare/token":
		mu.Lock()
		defer mu.Unlock()
		token := str("token")
		if token == "" && str("accountId") != "" {
			token = session.pending
		}
		res, err := signIn(token, str("accountId"))
		if err != nil {
			errJSON(w, 400, err.Error())
			return
		}
		writeJSON(w, 200, res)

	case "POST /api/cloudflare/signout":
		mu.Lock()
		defer mu.Unlock()
		if running() {
			errJSON(w, 409, "Wait until the run is done.")
			return
		}
		session.cf, session.pending, session.accounts, session.inspection, session.r2Group = nil, "", nil, nil, ""
		writeJSON(w, 200, who())

	case "POST /api/key":
		mu.Lock()
		defer mu.Unlock()
		driveName := or(str("driveName"), "company drive")
		if str("provider") == "r2" {
			if session.cf == nil {
				errJSON(w, 400, "Sign in to Cloudflare first.")
				return
			}
			if useSignIn, _ := body["useSignIn"].(bool); useSignIn {
				if session.r2Group == "" {
					errJSON(w, 400, "Your Cloudflare sign-in can’t make keys. Sign in again with the link for R2, or use an R2 key you made.")
					return
				}
				ins := map[string]any{"kind": "full", "provider": "r2", "accountId": session.account.ID, "permissionGroup": session.r2Group, "viaSignIn": true,
					"suggestedBucket": slug(driveName) + "-files"}
				session.key, session.inspection = &key{APIToken: session.cf.token, Account: true}, ins
				writeJSON(w, 200, ins)
				return
			}
			apiToken := str("apiToken")
			k := &key{KeyID: str("keyId"), Key: str("key")}
			if useFile, _ := body["useFile"].(bool); useFile && session.r2File != nil {
				k = &key{KeyID: session.r2File.KeyID, Key: session.r2File.Key}
			}
			if apiToken == "" && (k.KeyID == "" || k.Key == "") {
				errJSON(w, 400, "Paste the API token, or both parts of the R2 key.")
				return
			}
			var ins map[string]any
			var err error
			if apiToken != "" {
				ins, err = r2InspectToken(apiToken, session.account.ID)
				k = &key{APIToken: apiToken}
			} else {
				ins, err = r2InspectKey(session.account.ID, k.KeyID, k.Key, strings.ToLower(str("bucket")))
			}
			if err != nil {
				errJSON(w, 400, err.Error())
				return
			}
			ins["suggestedBucket"] = slug(driveName) + "-files"
			session.key, session.inspection = k, ins
			writeJSON(w, 200, ins)
			return
		}
		k := &key{KeyID: str("keyId"), Key: str("key")}
		if useFile, _ := body["useFile"].(bool); useFile && session.key != nil {
			k = session.key
		}
		if k.KeyID == "" || k.Key == "" {
			errJSON(w, 400, "Paste both parts of the key: the keyID and the applicationKey.")
			return
		}
		ins, err := b2Inspect(k.KeyID, k.Key)
		if err != nil {
			errJSON(w, 400, err.Error())
			return
		}
		ins["suggestedBucket"] = slug(driveName) + "-files-" + randomHex(3)
		session.key, session.inspection = k, ins
		writeJSON(w, 200, ins)

	case "POST /api/run":
		mu.Lock()
		defer mu.Unlock()
		ins := session.inspection
		if session.key == nil || ins == nil || ins["kind"] == "unusable" {
			errJSON(w, 400, "Check a key first.")
			return
		}
		if session.cf == nil {
			errJSON(w, 400, "Sign in to Cloudflare first.")
			return
		}
		if running() {
			errJSON(w, 409, "Setup is already running.")
			return
		}
		driveName := str("driveName")
		if len([]rune(driveName)) > 60 {
			driveName = string([]rune(driveName)[:60])
		}
		worker := slug(or(str("worker"), driveName))
		email := strings.ToLower(str("email"))
		bucket := strings.ToLower(str("bucket"))
		if driveName == "" {
			errJSON(w, 400, "Give the drive a name.")
			return
		}
		if !emailRe.MatchString(email) {
			errJSON(w, 400, "Type your work email.")
			return
		}
		_, hasBucket := ins["bucket"].(map[string]string)
		_, hasMissing := ins["bucketMissing"].(string)
		needsName := ins["kind"] == "full" || (ins["kind"] == "broad" && !hasBucket && !hasMissing)
		if needsName && ins["provider"] == "r2" && !r2BucketRe.MatchString(bucket) {
			errJSON(w, 400, "A bucket name is 3 to 63 lowercase letters, digits or hyphens.")
			return
		}
		if ins["kind"] == "full" && ins["provider"] != "r2" && (!b2BucketRe.MatchString(bucket) || strings.HasPrefix(bucket, "b2-")) {
			errJSON(w, 400, "A bucket name is 6 to 63 letters, digits or hyphens, and can’t start with “b2-”.")
			return
		}
		// a Worker with this name that isn't a drive is never overwritten; a drive set up before keeps its bucket
		s, err := session.cf.ScriptSettings(worker)
		if err != nil {
			errJSON(w, 500, err.Error())
			return
		}
		if s != nil && !IsDrive(s.Bindings) {
			errJSON(w, 409, worker+".workers.dev is already used by another Worker on your account. Choose another web address.")
			return
		}
		if s != nil {
			bucket = or(bindingText(s.Bindings, "BUCKET_NAME"), bucket)
		}
		runSetup(driveOpts{DriveName: driveName, Worker: worker, Email: email, Bucket: bucket, VersionDays: 30})
		writeJSON(w, 202, map[string]bool{"started": true})

	case "GET /api/drives":
		mu.Lock()
		c := session.cf
		mu.Unlock()
		version := payloadText("version.txt")
		if c == nil {
			writeJSON(w, 200, map[string]any{"drives": []any{}, "version": version})
			return
		}
		drives, err := listDrives(c)
		if err != nil {
			errJSON(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"drives": drives, "version": version})

	case "POST /api/update":
		mu.Lock()
		defer mu.Unlock()
		if running() {
			errJSON(w, 409, "Something is already running.")
			return
		}
		if session.cf == nil {
			errJSON(w, 400, "Sign in to Cloudflare first.")
			return
		}
		worker := str("worker")
		if !workerRe.MatchString(worker) {
			errJSON(w, 400, "Which drive?")
			return
		}
		runUpdate(worker)
		writeJSON(w, 200, map[string]bool{"started": true})

	case "POST /api/owner", "POST /api/newkey":
		// a new owner key for an existing drive (newkey.go)
		mu.Lock()
		c, busy := session.cf, running()
		mu.Unlock()
		if busy {
			errJSON(w, 409, "Something is already running.")
			return
		}
		if c == nil {
			errJSON(w, 400, "Sign in to Cloudflare first.")
			return
		}
		worker := str("worker")
		if !workerRe.MatchString(worker) {
			errJSON(w, 400, "Which drive?")
			return
		}
		if route == "POST /api/owner" {
			_, db, err := driveForKey(c, worker)
			if err != nil {
				errJSON(w, 400, err.Error())
				return
			}
			writeJSON(w, 200, map[string]string{"email": ownerEmailGuess(c, db)})
			return
		}
		email := strings.ToLower(str("email"))
		if !emailRe.MatchString(email) {
			errJSON(w, 400, "Type the owner’s work email.")
			return
		}
		key, url, err := newOwnerKey(c, worker, email)
		if err != nil {
			errJSON(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]string{"adminKey": key, "url": url, "email": email})

	case "GET /api/progress":
		mu.Lock()
		defer mu.Unlock()
		if session.run == nil {
			writeJSON(w, 200, map[string]any{"steps": []any{}})
			return
		}
		writeJSON(w, 200, session.run)

	default:
		errJSON(w, 404, "not found")
	}
}
