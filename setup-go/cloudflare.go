package main

// Cloudflare's REST API with the token the person pasted. Everything happens on their own account.

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"path"
	"sort"
	"strings"
	"time"
)

const cfAPI = "https://api.cloudflare.com/client/v4"

var httpClient = &http.Client{Timeout: 90 * time.Second}

type cfError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type CF struct {
	token   string
	account string
}

// APIError keeps Cloudflare's error code (10007: no such Worker).
type APIError struct {
	Status int
	Code   int
	Msg    string
}

func (e *APIError) Error() string { return "Cloudflare: " + e.Msg }

// do sends one request; bearer overrides the token (asset uploads use their own).
func (c *CF) do(method, url string, body io.Reader, contentType, bearer string) (json.RawMessage, error) {
	req, err := http.NewRequest(method, url, body)
	if err != nil {
		return nil, err
	}
	if bearer == "" {
		bearer = c.token
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	var env struct {
		Success bool            `json:"success"`
		Errors  []cfError       `json:"errors"`
		Result  json.RawMessage `json:"result"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return nil, &APIError{res.StatusCode, 0, fmt.Sprintf("unexpected answer (%d)", res.StatusCode)}
	}
	if !env.Success {
		e := &APIError{Status: res.StatusCode, Msg: fmt.Sprintf("error %d", res.StatusCode)}
		if len(env.Errors) > 0 {
			e.Code, e.Msg = env.Errors[0].Code, env.Errors[0].Message
		}
		return nil, e
	}
	return env.Result, nil
}

func (c *CF) get(p string, out any) error {
	raw, err := c.do("GET", cfAPI+p, nil, "", "")
	if err != nil {
		return err
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}

func (c *CF) send(method, p string, in, out any) error {
	b, _ := json.Marshal(in)
	raw, err := c.do(method, cfAPI+p, bytes.NewReader(b), "application/json", "")
	if err != nil {
		return err
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}

func (c *CF) acc(p string) string { return "/accounts/" + c.account + p }

type Account struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Accounts the token reaches. Works for any token with account access, so it doubles as the sign-in check.
func (c *CF) Accounts() ([]Account, error) {
	var list []Account
	err := c.get("/accounts?per_page=50", &list)
	return list, err
}

// ---------- Workers ----------

type Binding map[string]any

type ScriptSettings struct {
	Bindings           []Binding `json:"bindings"`
	CompatibilityDate  string    `json:"compatibility_date"`
	CompatibilityFlags []string  `json:"compatibility_flags"`
}

// Settings of a Worker, or nil when there is no Worker with that name.
func (c *CF) ScriptSettings(name string) (*ScriptSettings, error) {
	var s ScriptSettings
	err := c.get(c.acc("/workers/scripts/"+name+"/settings"), &s)
	var ae *APIError
	if errors.As(err, &ae) && (ae.Code == 10007 || ae.Status == 404) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &s, nil
}

func (c *CF) Scripts() ([]string, error) {
	var list []struct {
		ID string `json:"id"`
	}
	if err := c.get(c.acc("/workers/scripts"), &list); err != nil {
		return nil, err
	}
	names := make([]string, len(list))
	for i, s := range list {
		names[i] = s.ID
	}
	return names, nil
}

// The account's workers.dev subdomain; a new account gets one (the first free of a few tries).
func (c *CF) Subdomain(create string) (string, error) {
	var sub struct {
		Subdomain string `json:"subdomain"`
	}
	err := c.get(c.acc("/workers/subdomain"), &sub)
	if err == nil && sub.Subdomain != "" {
		return sub.Subdomain, nil
	}
	if create == "" {
		if err == nil {
			err = errors.New("no workers.dev address on this account yet")
		}
		return "", err
	}
	for i := 0; i < 4; i++ {
		name := create
		if i > 0 {
			name = fmt.Sprintf("%s-%s", create, randomHex(2))
		}
		if err = c.send("PUT", c.acc("/workers/subdomain"), map[string]string{"subdomain": name}, &sub); err == nil {
			return sub.Subdomain, nil
		}
	}
	return "", fmt.Errorf("couldn’t give your account a workers.dev address: %w", err)
}

// IsDrive: a Worker is a drive when it has the drive's database, its name setting and its web app.
func IsDrive(bindings []Binding) bool {
	has := func(typ, name string) bool {
		for _, b := range bindings {
			if b["type"] == typ && (name == "" || b["name"] == name) {
				return true
			}
		}
		return false
	}
	return has("d1", "DB") && has("plain_text", "DRIVE_NAME") && has("assets", "")
}

func bindingText(bindings []Binding, name string) string {
	for _, b := range bindings {
		if b["name"] == name {
			if s, ok := b["text"].(string); ok {
				return s
			}
		}
	}
	return ""
}

// ---------- D1 ----------

type Database struct {
	ID      string
	Name    string
	Created bool
}

func (c *CF) EnsureDatabase(name string) (Database, error) {
	var list []struct {
		UUID string `json:"uuid"`
		Name string `json:"name"`
	}
	if err := c.get(c.acc("/d1/database?name="+name), &list); err != nil {
		return Database{}, err
	}
	for _, d := range list {
		if d.Name == name {
			return Database{d.UUID, name, false}, nil
		}
	}
	var made struct {
		UUID string `json:"uuid"`
	}
	if err := c.send("POST", c.acc("/d1/database"), map[string]string{"name": name}, &made); err != nil {
		return Database{}, err
	}
	return Database{made.UUID, name, true}, nil
}

func (c *CF) query(db, sql string) ([]map[string]any, error) {
	var res []struct {
		Results []map[string]any `json:"results"`
	}
	if err := c.send("POST", c.acc("/d1/database/"+db+"/query"), map[string]string{"sql": sql}, &res); err != nil {
		return nil, err
	}
	var rows []map[string]any
	for _, r := range res {
		rows = append(rows, r.Results...)
	}
	return rows, nil
}

// Migrate applies the release's migrations that the database doesn't have yet, recorded in the same
// d1_migrations table wrangler uses, so a drive can be updated with either tool. Returns how many it applied.
func (c *CF) Migrate(db string) (int, error) {
	if _, err := c.query(db, "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)"); err != nil {
		return 0, err
	}
	rows, err := c.query(db, "SELECT name FROM d1_migrations")
	if err != nil {
		return 0, err
	}
	applied := map[string]bool{}
	for _, r := range rows {
		if n, ok := r["name"].(string); ok {
			applied[n] = true
		}
	}
	files, _ := fs.Glob(payload, "payload/migrations/*.sql")
	sort.Strings(files)
	n := 0
	for _, f := range files {
		name := path.Base(f)
		if applied[name] {
			continue
		}
		sql, _ := payload.ReadFile(f)
		if _, err := c.query(db, string(sql)); err != nil {
			return n, fmt.Errorf("%s: %w", name, err)
		}
		if _, err := c.query(db, "INSERT INTO d1_migrations (name) VALUES ('"+strings.ReplaceAll(name, "'", "''")+"')"); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

// ---------- R2 ----------

// CreateBucket makes the bucket unless it is there already; reports whether it made it.
func (c *CF) CreateBucket(name string) (bool, error) {
	err := c.get(c.acc("/r2/buckets/"+name), nil)
	if err == nil {
		return false, nil
	}
	var ae *APIError
	if !errors.As(err, &ae) || (ae.Status != 404 && ae.Code != 10006) {
		return false, err
	}
	return true, c.send("POST", c.acc("/r2/buckets"), map[string]string{"name": name}, nil)
}

func (c *CF) SetLifecycle(bucket string, versionDays int) error {
	return c.send("PUT", c.acc("/r2/buckets/"+bucket+"/lifecycle"), r2Lifecycle(versionDays), nil)
}

func (c *CF) SetCors(bucket string, origins []string) error {
	return c.send("PUT", c.acc("/r2/buckets/"+bucket+"/cors"), r2Cors(origins), nil)
}

// ---------- deploy ----------

func payloadText(name string) string {
	b, _ := payload.ReadFile("payload/" + name)
	return strings.TrimSpace(string(b))
}

// Deploy uploads the web app and the release's Worker with these bindings. Secrets already on the Worker stay.
func (c *CF) Deploy(worker string, bindings []Binding) error {
	script := c.acc("/workers/scripts/" + worker)
	// web files: Cloudflare says which of them it doesn't have yet
	type asset struct {
		data  []byte
		ctype string
	}
	byHash := map[string]asset{}
	manifest := map[string]map[string]any{}
	err := fs.WalkDir(payload, "payload/web", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, _ := payload.ReadFile(p)
		ext := path.Ext(p)
		sum := sha256.Sum256([]byte(base64.StdEncoding.EncodeToString(data) + strings.TrimPrefix(ext, ".")))
		h := hex.EncodeToString(sum[:])[:32]
		ct := mime.TypeByExtension(ext)
		if ct == "" {
			ct = "application/octet-stream"
		}
		byHash[h] = asset{data, ct}
		manifest[strings.TrimPrefix(p, "payload/web")] = map[string]any{"hash": h, "size": len(data)}
		return nil
	})
	if err != nil {
		return err
	}
	var sess struct {
		JWT     string     `json:"jwt"`
		Buckets [][]string `json:"buckets"`
	}
	if err := c.send("POST", script+"/assets-upload-session", map[string]any{"manifest": manifest}, &sess); err != nil {
		return fmt.Errorf("web files: %w", err)
	}
	completion := sess.JWT
	for _, bucket := range sess.Buckets {
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		for _, h := range bucket {
			a := byHash[h]
			hdr := textproto.MIMEHeader{}
			hdr.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, h, h))
			hdr.Set("Content-Type", a.ctype)
			w, _ := mw.CreatePart(hdr)
			w.Write([]byte(base64.StdEncoding.EncodeToString(a.data)))
		}
		mw.Close()
		raw, err := c.do("POST", cfAPI+c.acc("/workers/assets/upload?base64=true"), &buf, mw.FormDataContentType(), sess.JWT)
		if err != nil {
			return fmt.Errorf("web files: %w", err)
		}
		var done struct {
			JWT string `json:"jwt"`
		}
		json.Unmarshal(raw, &done)
		if done.JWT != "" {
			completion = done.JWT
		}
	}
	// the Worker; the assets settings match api/wrangler.toml's [assets]
	bundle, _ := payload.ReadFile("payload/worker/index.js")
	meta := map[string]any{
		"main_module":        "index.js",
		"compatibility_date": payloadText("compatibility_date.txt"),
		"bindings":           bindings,
		"keep_bindings":      []string{"secret_text", "secret_key"},
		"assets": map[string]any{
			"jwt": completion,
			"config": map[string]any{
				"not_found_handling": "single-page-application",
				"run_worker_first":   []string{"/api/*", "/s/*", "/download/*"},
			},
		},
	}
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	mj, _ := json.Marshal(meta)
	hdr := textproto.MIMEHeader{}
	hdr.Set("Content-Disposition", `form-data; name="metadata"`)
	hdr.Set("Content-Type", "application/json")
	w, _ := mw.CreatePart(hdr)
	w.Write(mj)
	hdr = textproto.MIMEHeader{}
	hdr.Set("Content-Disposition", `form-data; name="index.js"; filename="index.js"`)
	hdr.Set("Content-Type", "application/javascript+module")
	w, _ = mw.CreatePart(hdr)
	w.Write(bundle)
	mw.Close()
	if _, err := c.do("PUT", cfAPI+script, &buf, mw.FormDataContentType(), ""); err != nil {
		return err
	}
	// its workers.dev address on
	return c.send("POST", script+"/subdomain", map[string]bool{"enabled": true}, nil)
}

func (c *CF) PutSecrets(worker string, secrets map[string]string) error {
	keys := make([]string, 0, len(secrets))
	for k := range secrets {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		body := map[string]string{"name": k, "text": secrets[k], "type": "secret_text"}
		if err := c.send("PUT", c.acc("/workers/scripts/"+worker+"/secrets"), body, nil); err != nil {
			return fmt.Errorf("%s: %w", k, err)
		}
	}
	return nil
}

// newDriveBindings: the settings of a new drive (what api/wrangler.toml holds, filled in).
func newDriveBindings(o driveOpts, accountID string, db Database, st storage) []Binding {
	text := func(name, v string) Binding { return Binding{"type": "plain_text", "name": name, "text": v} }
	b := []Binding{
		text("DRIVE_NAME", o.DriveName),
		text("ACCOUNT_ID", accountID),
		text("AUTH_MODE", "dev"),
		text("VERSION_DAYS", fmt.Sprint(o.VersionDays)),
		text("BUCKET_NAME", st.Bucket),
		text("PRICES", st.Prices),
		{"type": "d1", "name": "DB", "id": db.ID},
		{"type": "assets", "name": "ASSETS"},
	}
	if st.R2 {
		b = append(b, Binding{"type": "r2_bucket", "name": "DRIVE", "bucket_name": st.Bucket})
	} else {
		b = append(b, text("STORAGE", "s3"), text("S3_ENDPOINT", st.Endpoint), text("S3_REGION", st.Region), text("S3_BUCKET", st.Bucket))
	}
	return b
}

// liveBindings: a drive's bindings as Cloudflare has them, ready to deploy again (secrets are kept apart).
func liveBindings(s *ScriptSettings) ([]Binding, string) {
	var out []Binding
	db := ""
	for _, b := range s.Bindings {
		switch b["type"] {
		case "secret_text", "secret_key":
			continue
		case "d1":
			id, _ := b["id"].(string)
			if id == "" {
				id, _ = b["database_id"].(string)
			}
			if b["name"] == "DB" {
				db = id
			}
			out = append(out, Binding{"type": "d1", "name": b["name"], "id": id})
		default:
			out = append(out, b)
		}
	}
	return out, db
}
