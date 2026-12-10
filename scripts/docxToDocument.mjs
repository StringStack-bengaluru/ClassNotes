
/**
 * Convert chapter .docx files into .document.json
 * (structured blocks that preserve paragraphs, breaks, lists, tables, basic inline format).
 *
 * Parallel to docxToContent.mjs (Q&A). Does not modify Q&A output.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CHAPTERS_DIR = path.join(ROOT, 'public', 'chapters');

const EXTRACT_PY = `
import zipfile, xml.etree.ElementTree as ET, json, re, sys, os, base64, hashlib

path = sys.argv[1]
media_dir = sys.argv[2] if len(sys.argv) > 2 else ""
media_url_prefix = sys.argv[3] if len(sys.argv) > 3 else ""

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
RP = "{http://schemas.openxmlformats.org/package/2006/relationships}"

NS = {"r": "http://schemas.openxmlformats.org/package/2006/relationships"}

def local(tag):
    return tag.split("}")[-1] if "}" in tag else tag

with zipfile.ZipFile(path) as z:
    root = ET.fromstring(z.read("word/document.xml"))
    rels = {}
    try:
        rel_root = ET.fromstring(z.read("word/_rels/document.xml.rels"))
        for rel in rel_root:
            rid = rel.attrib.get("Id")
            target = rel.attrib.get("Target")
            if rid and target:
                rels[rid] = target.replace("\\\\", "/")
    except KeyError:
        pass

    def extract_image(rid):
        target = rels.get(rid)
        if not target:
            return None
        if target.startswith("/"):
            zip_path = target.lstrip("/")
        else:
            zip_path = "word/" + target
        try:
            data = z.read(zip_path)
        except KeyError:
            return None
        ext = os.path.splitext(zip_path)[1].lower() or ".png"
        if ext not in (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"):
            ext = ".png"
        if not media_dir:
            mime = "image/jpeg" if ext in (".jpg", ".jpeg") else "image/png"
            return {"src": f"data:{mime};base64," + base64.b64encode(data).decode("ascii"), "alt": ""}
        os.makedirs(media_dir, exist_ok=True)
        digest = hashlib.sha1(data).hexdigest()[:12]
        name = f"img-{digest}{ext}"
        out = os.path.join(media_dir, name)
        if not os.path.exists(out):
            with open(out, "wb") as f:
                f.write(data)
        return {"src": media_url_prefix.rstrip("/") + "/" + name, "alt": ""}

    def run_props(rPr):
        bold = italic = underline = False
        mono = False
        if rPr is None:
            return bold, italic, underline, mono
        if rPr.find(W + "b") is not None or rPr.find(W + "bCs") is not None:
            bold = True
        if rPr.find(W + "i") is not None or rPr.find(W + "iCs") is not None:
            italic = True
        u = rPr.find(W + "u")
        if u is not None and u.attrib.get(W + "val", "single") != "none":
            underline = True
        fonts = rPr.find(W + "rFonts")
        if fonts is not None:
            for attr in fonts.attrib.values():
                if re.search(r"consolas|courier|monaco|menlo|source.?code|fira.?code|cascadia", attr or "", re.I):
                    mono = True
                    break
        return bold, italic, underline, mono

    def collect_runs(p):
        runs = []
        def walk(el):
            for child in list(el):
                ctag = local(child.tag)
                if ctag == "r":
                    rPr = child.find(W + "rPr")
                    b, i, u, mono = run_props(rPr)
                    text_parts = []
                    for sub in child:
                        st = local(sub.tag)
                        if st == "t" and sub.text:
                            text_parts.append(sub.text)
                        elif st == "tab":
                            text_parts.append("\\t")
                        elif st == "br":
                            text_parts.append("\\n")
                        elif st == "drawing":
                            blip = None
                            for d in sub.iter():
                                if local(d.tag) == "blip":
                                    blip = d
                                    break
                            if blip is not None:
                                rid = None
                                for k, v in blip.attrib.items():
                                    if k.endswith("}embed") or k == "embed":
                                        rid = v
                                        break
                                img = extract_image(rid) if rid else None
                                if img:
                                    runs.append({"type": "image", **img})
                    if text_parts:
                        runs.append({
                            "text": "".join(text_parts),
                            "bold": b,
                            "italic": i,
                            "underline": u,
                            "mono": mono,
                        })
                elif ctag == "hyperlink":
                    walk(child)
                elif ctag in ("ins", "smartTag", "sdt", "sdtContent"):
                    walk(child)
        walk(p)
        return runs

    def p_style(p):
        pPr = p.find(W + "pPr")
        if pPr is None:
            return "Normal", False, "left", False
        style_el = pPr.find(W + "pStyle")
        style = style_el.attrib.get(W + "val", "Normal") if style_el is not None else "Normal"
        num = pPr.find(W + "numPr") is not None
        jc = pPr.find(W + "jc")
        align = jc.attrib.get(W + "val", "left") if jc is not None else "left"
        ind = pPr.find(W + "ind")
        indented = ind is not None
        return style, num, align, indented

    def is_junk_text(s):
        s = s.strip()
        if not s:
            return False
        # Do NOT drop bare numbers — answers like "65" / "66" are real content.
        if re.search(r"BTM Layout|Bengaluru|560076|8050749191", s, re.I):
            return True
        if re.match(r"^StringStack\\.ai", s, re.I) and len(s) < 40:
            return True
        return False

    def is_ascii_diagram_line(s):
        """Inheritance trees drawn with spaces, slashes, and arrows — not Java code."""
        raw = (s or "").replace("\\u00a0", " ").replace("\\xa0", " ").replace("\u00a0", " ")
        line = raw.strip()
        if not line:
            return False
        if re.search(
            r"[{};=]|\\b(class|extends|import|return|new|public|private|protected|void|int|if|else|for|while)\\b",
            line,
        ):
            return False
        if re.fullmatch(r"[/\\\\|_↓↑→←↗↘↙↖+\\-\\s]+", line):
            if re.search(r"[↓↑→←↗↘↙↖]", line):
                return True
            if "/" in line and "\\\\" in line:
                return True
            if "|" in line and not re.fullmatch(r"\\|+", line):
                return True
            return False
        # Indented SQL keywords are query lines, not inheritance-tree labels.
        if line.upper() in ("CASE", "WHEN", "ELSE", "END", "SELECT", "FROM", "WHERE"):
            return False
        ident = r"(?:Demo\\d+|[A-Z][A-Za-z0-9]*)"
        if re.match(r"^\\s{2,}", raw) and re.fullmatch(ident + r"(?:\\s+" + ident + r")*", line):
            return True
        if re.fullmatch(ident + r"(?:\\s{2,}" + ident + r")+", line):
            return True
        return False

    def is_tree_or_flow_line(s):
        """ASCII/box-drawing branches: |-- method() → Inherited, └── child."""
        raw = (s or "").replace("\\u00a0", " ").replace("\\xa0", " ").replace("\u00a0", " ")
        line = raw.strip()
        if not line:
            return False
        if re.search(r"\\bclass\\s+[A-Z]", line) or re.search(r"[{};]|\\b(import|return)\\b", line):
            if not re.match(r"^[|└├]", line):
                return False
        if re.match(r"^\\|(?:-)+", line):
            return True
        if "└" in line or "├" in line:
            return True
        if re.match(r"^\\|\\s", line) or re.match(r"^\\|-", line):
            return True
        if re.match(r"^→", line):
            return True
        if re.fullmatch(r"[┌┐└┘─│┴┬├┤╭╮╯╰\\s]+", line) and re.search(r"[┌┐└┘─│┴┬├┤]", line):
            return True
        return False

    def is_flow_label_line(s):
        """Short flowchart labels that Word often marks as Consolas — not Java."""
        st = re.sub(r"\\s+", " ", (s or "").replace("\\u00a0", " ").replace("\\xa0", " ").replace("\u00a0", " ")).strip()
        if not st:
            return False
        if re.search(r"[{}]", st):
            return False
        if re.fullmatch(r"(?:Demo\\d+|Child|Parent|Object)\\s+constructor", st, re.I):
            return True
        if re.fullmatch(r"super\\(\\.{3}\\)|super\\(\\)|this\\(\\)", st):
            return True
        if re.fullmatch(r"(?:this|super)\\.variable", st):
            return True
        if re.fullmatch(r"\\.(?:java|class)", st, re.I):
            return True
        if st in ("...", "…"):
            return True
        return False

    def is_pattern_output_line(s):
        """Star/dollar sample output from pattern programs — not Java."""
        raw = (s or "").replace("\\u00a0", " ").replace("\\xa0", " ").replace("\u00a0", " ")
        line = raw.strip()
        if not line:
            return False
        if re.search(r"[{};=]|System\\.|for\\s*\\(|class\\s+", line):
            return False
        if re.search(r"[A-Za-z]", line):
            return False
        if re.fullmatch(r"[\\s*$#]+", line) and re.search(r"[*$#]", line):
            if line.count("*") + line.count("$") + line.count("#") >= 2:
                return True
            return False
        return False

    def is_code_line(s):
        line = (s or "").replace("\\u00a0", " ").replace("\\xa0", " ").strip()
        # Also normalize real NBSP if present in XML text
        line = line.replace("\u00a0", " ").strip()
        if not line:
            return False
        if (
            is_ascii_diagram_line(s)
            or is_pattern_output_line(s)
            or is_tree_or_flow_line(s)
            or is_flow_label_line(s)
        ):
            return False
        # Numbered questions are never code: "16. What is the truth table of &&?"
        if re.match(r"^\\d+[G]?[.)]\\s+", line):
            return False
        # Before the short-English filter, so "INSERT INTO person VALUES" stays SQL.
        if is_sql_line(line) or is_python_line(line) or is_sql_fragment(line):
            return True
        # Type section labels in notes: float: / double: — not code
        if re.fullmatch(
            r"(?:byte|short|int|long|float|double|boolean|char|void|String):",
            line,
            re.I,
        ):
            return False
        # English answer sentences mis-styled as mono in Word
        if line.endswith(".") and re.search(
            r"\\b(is|are|was|were|can|uses|use|than|more|less|when|because|while|provides|represents|means|allows|since|therefore|produces)\\b",
            line,
            re.I,
        ) and not re.search(r"[{}();]", line) and " " in line:
            return False
        # Sample outputs / short English labels — never code
        # e.g. "Grade B", "Child Ticket", "Invalid Day", "Not divisible"
        if re.fullmatch(r"[A-Za-z][A-Za-z]*(?:\\s+[A-Za-z][A-Za-z]*){1,4}", line) and not re.search(
            r"[(){};=<>.%/+\\-]|\\b(import|class|public|private|return|new|void|int|if|else)\\b",
            line,
        ):
            return False
        if re.fullmatch(r"[(){}\\s;]+", line) and re.search(r"[(){};]", line):
            return True
        # A footnote that starts with * and reads as a sentence, not a comment line.
        # "*For a protected instance member..." / "*args collects additional..."
        if (
            line.endswith(".")
            and len(line.split()) > 14
            and " " in line
            and not re.search(r"[{}]", line)
            and re.search(
                r"\\b(is|are|was|were|must|should|can|provides|collects|means|requires|accessed)\\b",
                line,
                re.I,
            )
        ):
            return False
        if re.match(r"^(//|/\\*|\\*|@\\w+)", line):
            return True
        # Bare operators / operator + label (catalog lists)
        if re.fullmatch(
            r"(?:[+\\-*/%]=?|==|!=|<=|>=|>>>|<<|>>|<|>|&&|\\|\\||!|\\+\\+|--|&|\\||\\^|~)",
            line,
        ):
            return True
        if re.fullmatch(
            r"(?:[+\\-*/%]=?|==|!=|<=|>=|>>>|<<|>>|<|>|&&|\\|\\||!|\\+\\+|--)\\s+[A-Za-z][A-Za-z ]+$",
            line,
        ):
            return True
        # Bare Java type names used as catalogs: byte / short / int / double
        if re.fullmatch(
            r"(?:byte|short|int|long|float|double|boolean|char|void|String)",
            line,
        ):
            return True
        # Teaching catalogs with arrow: float → 23 mantissa bits / 1 bit → Sign
        if re.match(
            r"^(?:(?:\\d+\\s+bits?)|(?:byte|short|int|long|float|double|boolean|char|String))\\s*(?:→|->)\\s*.+$",
            line,
            re.I,
        ):
            return True
        # Short spec lines: 4 bytes / 8 bytes / Lower precision
        if re.fullmatch(r"\\d+\\s+bytes", line, re.I):
            return False
        if re.fullmatch(r"(?:Lower|Higher)\\s+precision", line, re.I):
            return False
        # Short comparison used as an example: a == 10
        if re.fullmatch(r"[A-Za-z_]\\w*\\s*(?:==|!=|<=|>=)\\s*\\d+", line):
            return True
        # File-extension labels: .py      Python code
        if re.match(r"^\\.[A-Za-z0-9]+\\s+[A-Za-z]", line):
            return False
        # Continuation lines inside expressions / println args — not English sentences
        if re.match(r"^[+*/,.]\\s*", line) and not re.search(
            r"\\b(is|are|produces|uses)\\b",
            line,
            re.I,
        ):
            return True
        if '"' in line and "+" in line:
            # "Unlike C++ ... 'S';" is an answer, not a string concatenation.
            if not (line.endswith(".") and len(line.split()) > 12):
                return True
        # Field / chained access used as println continuation: bird1.cost
        if re.fullmatch(r"[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)+(?:\\(\\))?", line):
            if re.search(r"\\.(java|class|txt|json|xml|html|css)$", line, re.I):
                return False
            return True
        # Cast / call that starts with "(" and may end in a // comment.
        # ((Calculator1) c).subtract(10, 5); // downcasting
        if "//" in line or line.lstrip().startswith("("):
            code_prefix = line.split("//", 1)[0].strip()
            if code_prefix and re.search(r"[;{}()]", code_prefix):
                if not re.search(
                    r"\\b(is|are|was|were|because|therefore|however|explains|means|allows|provides)\\b",
                    code_prefix,
                    re.I,
                ):
                    return True
        # Method/assignment statements, optionally with a trailing // comment
        # e.g. ref.methodFour(); // Compilation error
        if re.match(
            r"^(?:[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*|\\)\\s*[;}])",
            line,
        ) and re.search(r"[;{}()=]|\\b(new|return|class|public|private|void|int)\\b", line):
            if re.search(r"//", line) or line.rstrip().endswith((";", "{", "}", ");", "};")):
                if not (
                    line.endswith(".")
                    and " " in line
                    and re.search(
                        r"\\b(is|are|was|were|can|because|therefore|however|therefore)\\b",
                        line,
                        re.I,
                    )
                    and not re.search(r"[(){};=]", line.split("//")[0])
                ):
                    code_prefix = line.split("//")[0].strip()
                    if code_prefix and (
                        re.search(r"[;{}()=]", code_prefix)
                        or re.search(r"\\b(new|return|class)\\b", code_prefix)
                    ):
                        # An answer that ends with an example is still a sentence.
                        if len(line.split()) > 12 and re.search(
                            r"\\b(for example|keyword|the|must)\\b",
                            line,
                            re.I,
                        ):
                            return False
                        return True
        # } else {  |  else {  |  else if (...) {
        if re.match(r"^}\\s*else\\b", line) or re.match(r"^else(\\s+if\\b|\\s*\\{|\\s*$)", line):
            return True
        # } catch (Type e) {  |  catch (Type e) {  |  } finally {  |  try {
        if re.match(r"^\\}?\\s*(?:catch|finally)\\b", line) or re.match(r"^try\\s*[({]", line):
            return True
        # for-loop increment continuation split onto its own line: divisor++) {
        if re.search(r"(?:\\+\\+|--)", line) and re.search(r"[){};]", line):
            if not (line.endswith(".") and len(line.split()) > 10):
                return True
        # Incomplete assignment / logical continuation: FindNumber findNumber =  |  ... &&
        if re.search(r"[=&|]$", line) or line.endswith(("&&", "||")):
            return True
        # Multi-line method / call opening: Page<Order> findByUserId...(
        if re.search(r"[\\w>]\\s*\\(\\s*$", line):
            return True
        # Parameter lines only: Type varName  where var starts lowercase (Java style)
        # Do NOT match "Grade B" / "Child Ticket" (both words capitalized).
        if not ("," in line and "<" not in line) and re.match(
            r"^(?:final\\s+)?(?:[A-Z][\\w.<>,\\[\\]?]*|(?:boolean|byte|short|int|long|float|double|char|var))\\s+[a-z]\\w*\\s*,?\\s*$",
            line,
        ):
            return True
        # Condition / expression fragment: number % 4 == 0) {
        if re.search(r"(%|==|!=|<=|>=|&&|\\|\\|)", line) and re.search(r"[){}]", line):
            if not (line.endswith(".") and len(line.split()) > 10):
                return True
        # Method / constructor signatures: void eat() {  |  public void start() {
        if re.match(
            r"^(?:public|private|protected|static|final|synchronized|native|abstract|default|\\s)*"
            r"(?:void|[A-Za-z_][\\w.<>,\\[\\]?]*)\\s+[A-Za-z_]\\w*\\s*\\([^;]*\\)\\s*\\{?\\s*$",
            line,
        ):
            return True
        if re.match(
            r"^(?:public|private|protected|\\s)*[A-Z]\\w*\\s*\\([^;]*\\)\\s*\\{?\\s*$",
            line,
        ):
            return True
        if re.match(
            r"^(package|import|class|interface|enum|record|public|protected|private|static|final|"
            r"abstract|return|throw|try|catch|finally|if|else|for|while|do|switch|case|default|"
            r"break|continue|new|System\\.|Page\\s*<)",
            line,
        ):
            # "try can be used..." / "throw is a statement..." are answers, not code.
            if (
                line.endswith(".")
                and " " in line
                and re.search(
                    r"\\b(is|are|can|cannot|used|using|means|invalid|alone|written|actually|obtains|returns|includes|does|called)\\b",
                    line,
                    re.I,
                )
            ):
                return False
            return True
        # Java statements end with ; — teaching placeholders like statement1; too
        if line.endswith(";"):
            return True
        return False

    def is_python_line(line):
        """A Python statement or command on its own line, not a sentence about Python."""
        s = (line or "").strip()
        if not s or "\\n" in s:
            return False
        if re.match(r"^>>>\\s+\\S", s):
            return True
        if re.match(r"^print\\s*\\(", s) and not re.search(
            r"\\b(function|displays|written|used)\\b",
            s,
            re.I,
        ):
            return True
        if re.match(r"^python3?\\s+(?:--[\\w.-]+|\\S+\\.py)\\b", s, re.I):
            return len(s.split()) <= 12
        if re.match(r"^javac\\s+\\S+\\.java\\b", s, re.I):
            return True
        if re.match(r"^java\\s+[A-Z]\\w*\\b", s) and not s.endswith("."):
            return len(s.split()) <= 12
        if re.match(r"^(?:class|def)\\s+[A-Za-z_]\\w*", s) and ":" in s and not s.endswith("."):
            return True
        if (
            re.match(r"^[A-Za-z_][\\w]*\\s*=\\s*\\S", s)
            and not s.endswith(".")
            and len(s.split()) <= 10
            and not re.search(r"\\b(is|are|means|assigns|used|example)\\b", s, re.I)
        ):
            return True
        return False

    def is_sql_fragment(line):
        """A line of a query that Word split away from SELECT: a column, WHEN, or RANK()."""
        s = (line or "").strip()
        if not s or s.endswith(".") or s.endswith("?"):
            return False
        if re.match(r"^[A-Za-z_][\\w.]*(?:\\s+[A-Za-z_][\\w.]*)?\\s*,\\s*$", s):
            return True
        if re.match(r"^(?:CASE|ELSE)\\b", s, re.I) and len(s.split()) <= 6:
            return True
        if re.match(r"^END\\s+AS\\s+[A-Za-z_]\\w*\\s*$", s, re.I):
            return True
        if re.match(r"^WHEN\\b", s, re.I) and re.search(r"\\bTHEN\\b", s, re.I) and len(s.split()) <= 12:
            return True
        if re.match(r"^[A-Za-z_]\\w*\\s*\\(.*\\)\\s+OVER\\b", s, re.I) and len(s.split()) <= 16:
            return True
        return False

    def is_sql_line(line):
        """SQL query text, not an English sentence that mentions SQL."""
        s = (line or "").strip()
        if not s:
            return False
        # Column definition: employee_id INT PRIMARY KEY,
        if re.match(
            r"^[A-Za-z_][\\w]*\\s+(?:INT|INTEGER|BIGINT|SMALLINT|TINYINT|MEDIUMINT|"
            r"VARCHAR|CHAR|NCHAR|NVARCHAR|TEXT|TINYTEXT|MEDIUMTEXT|LONGTEXT|"
            r"DATE|DATETIME|TIMESTAMP|TIME|YEAR|DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL|"
            r"BOOLEAN|BOOL|BIT|BLOB|JSON|ENUM|SET|SERIAL)\\b",
            s,
            re.I,
        ):
            # "In real projects..." is a sentence, not a column named In of type REAL.
            if s.endswith(".") or len(s.split()) > 16:
                return False
            return True
        # Value tuple: (1, 'IT', 'A Block'),
        if re.match(r"^\\(.*\\)\\s*,?\\s*$", s) and re.search(r"[,']", s):
            return True
        if re.match(r"^--\\s+\\S", s):
            return True
        # Clause that continues a query: WHERE country = 'India'
        if re.match(
            r"^(?:WHERE|AND|OR|ON|GROUP\\s+BY|ORDER\\s+BY|HAVING|LIMIT|OFFSET|"
            r"SET|VALUES|FROM|JOIN|INNER\\s+JOIN|LEFT\\s+JOIN|RIGHT\\s+JOIN|"
            r"FULL\\s+JOIN|CROSS\\s+JOIN|UNION|REFERENCES|PRIMARY\\s+KEY|"
            r"FOREIGN\\s+KEY|CONSTRAINT|UNIQUE|CHECK)\\b",
            s,
            re.I,
        ):
            # A long answer is not a clause: "Check whether the stored reference is null..."
            if s.endswith(".") and len(s.split()) > 10:
                return False
            # A comma alone is English ("AND needs both, while OR..."), not SQL.
            if re.search(r"[=<>'()*\`]", s):
                return True
            if len(s.split()) <= 6 and not re.search(
                r"\\b(?:needs|means|stands|while|because|both|true|false|used|using)\\b",
                s,
                re.I,
            ):
                return True
            return False
        m = re.match(
            r"^(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|USE|SHOW|"
            r"DESC|DESCRIBE|WITH|REPLACE)\\b\\s*(.*)$",
            s,
            re.I,
        )
        if not m:
            return False
        rest = m.group(2) or ""
        # "Use the new keyword..." is an answer, not USE database.
        if m.group(1).upper() == "USE" and not re.match(r"^[A-Za-z_][\\w]*\\s*;?\\s*$", rest):
            return False
        # "With transactional tables..." is an answer, not WITH cte AS (...).
        if m.group(1).upper() == "WITH" and not re.search(r"\\bAS\\b", rest, re.I):
            return False
        if m.group(1).upper() == "CREATE" and not re.match(
            r"^(?:OR\\s+REPLACE\\s+|UNIQUE\\s+|TEMPORARY\\s+|TEMP\\s+)*"
            r"(?:TABLE|DATABASE|INDEX|VIEW|SCHEMA|PROCEDURE|FUNCTION|TRIGGER|USER|ROLE)\\b",
            rest,
            re.I,
        ):
            return False
        # "SELECT specifies..." / "DROP removes..." / "INSERT INTO adds..."
        if re.match(
            r"^(?:is|are|only|lists|specifies|restricts|removes|adds|changes|deletes|clause|command)\\b",
            rest,
            re.I,
        ):
            return False
        if s.endswith(".") and len(s.split()) > 14:
            return False
        if re.match(r"^INTO\\s+and\\b", rest, re.I):
            return False
        if s.endswith(".") and not re.search(r"[;']", s):
            return False
        if '"' in s or re.search(r"[*();,'=<>\`]", s):
            return True
        if re.match(r"^(?:\\*|DISTINCT\\b|INTO\\b|[A-Za-z_][\\w.]*)", rest) and len(s.split()) <= 12:
            return True
        return False

    def code_looks_open(text):
        """True when a code chunk ends mid-expression (not merely inside a class body)."""
        t = (text or "").rstrip()
        if not t:
            return False
        # Lone operator tokens (+, -, *, /, &&, ||) are complete — do not glue the next line.
        last = t.splitlines()[-1].strip() if t else ""
        if re.fullmatch(
            r"(?:[+\\-*/%]=?|==|!=|<=|>=|>>>|<<|>>|<|>|&&|\\|\\||!|\\+\\+|--)",
            last,
        ):
            return False
        if t.endswith(("(", "+", ",", ".", "=", "&&", "||", "&", "|")):
            return True
        # Split for-header: for (int divisor = 2;  /  divisor * divisor <= number;
        if last.endswith(";") and t.count("(") > t.count(")"):
            return True
        # Unbalanced parentheses only — braces stay open for whole classes
        return t.count("(") > t.count(")")

    def is_expression_fragment(s):
        """Short non-prose line that belongs inside an open println / expression."""
        st = (s or "").strip()
        if not st:
            return False
        if is_code_line(st):
            return True
        if st.startswith("+") or st[:1] in (chr(34), chr(39)):
            return True
        # Avoid swallowing real answer sentences
        if st.endswith(".") and " " in st and len(st) > 40:
            return False
        if re.match(r"^\\d+[.)]\\s*", st):
            return False
        # Ternary / comparison continuation inside System.out.println(
        if "?" in st and ":" in st:
            return True
        if re.search(r"[<>!=]=?", st) and (chr(34) in st or chr(39) in st):
            if len(st) < 120 and not st.endswith("?"):
                return True
        # Identifiers / dotted paths / partial expressions
        if re.fullmatch(r"[A-Za-z_][\\w.]*", st):
            return True
        return False

    def stitch_open_code_with_paragraphs(items):
        """Pull expression/string fragments that sit between split code chunks back into code."""
        out = []
        i = 0
        while i < len(items):
            b = items[i]
            if b.get("type") != "code":
                out.append(b)
                i += 1
                continue
            text = b.get("text") or ""
            j = i + 1
            while j < len(items):
                nxt = items[j]
                if nxt.get("type") == "blank" and code_looks_open(text):
                    text += "\\n"
                    j += 1
                    continue
                if nxt.get("type") == "code" and code_looks_open(text):
                    text += "\\n" + (nxt.get("text") or "")
                    j += 1
                    continue
                if nxt.get("type") == "paragraph" and code_looks_open(text):
                    para = "".join((r.get("text") or "") for r in (nxt.get("runs") or []))
                    if is_expression_fragment(para) and not re.search(
                        r"\\b(logical|operator|uses|produces)\\b",
                        para,
                        re.I,
                    ):
                        if not (para.strip().endswith(".") and " " in para.strip() and len(para.strip()) > 40):
                            text += "\\n" + para
                            j += 1
                            continue
                break
            out.append({"type": "code", "text": text})
            i = j
        return out

    def peel_sample_output_from_code(items):
        """If a code block starts with sample output then import/class, split the label out."""
        out = []
        for b in items:
            if b.get("type") != "code":
                out.append(b)
                continue
            text = b.get("text") or ""
            lines = text.split("\\n")
            if len(lines) < 2:
                out.append(b)
                continue
            first = lines[0].strip()
            rest = "\\n".join(lines[1:]).lstrip("\\n")
            rest_l = rest.lstrip()
            starts_java = bool(
                re.match(
                    r"^(package|import|class|interface|enum|record|public|private|protected|@)\\b",
                    rest_l,
                )
            )
            first_is_java = bool(
                re.search(r"[;{}()=]|\\b(import|class|public|private|void|return|new)\\b", first)
            )
            if first and starts_java and not first_is_java:
                out.append({
                    "type": "paragraph",
                    "runs": [{
                        "text": lines[0],
                        "bold": False,
                        "italic": False,
                        "underline": False,
                        "mono": False,
                    }],
                    "align": "left",
                    "indent": False,
                })
                out.append({"type": "code", "text": rest})
            else:
                out.append(b)
        return out

    def stitch_code_sandwiched_paragraphs(items):
        """Merge code + code-looking paragraphs + code (e.g. '} else {' between two blocks)."""
        out = []
        i = 0
        while i < len(items):
            b = items[i]
            if b.get("type") != "code":
                out.append(b)
                i += 1
                continue
            text = b.get("text") or ""
            j = i + 1
            while j < len(items):
                nxt = items[j]
                if nxt.get("type") == "blank":
                    k = j
                    while k < len(items) and items[k].get("type") == "blank":
                        k += 1
                    if k >= len(items):
                        break
                    nxt2 = items[k]
                    if nxt2.get("type") == "code":
                        text += "\\n" * (k - j)
                        j = k
                        continue
                    if nxt2.get("type") == "paragraph":
                        para = "".join((r.get("text") or "") for r in (nxt2.get("runs") or []))
                        if is_code_line(para):
                            text += "\\n" * (k - j)
                            j = k
                            continue
                    break
                if nxt.get("type") == "paragraph":
                    para = "".join((r.get("text") or "") for r in (nxt.get("runs") or []))
                    if is_code_line(para):
                        text += "\\n" + para
                        j += 1
                        continue
                    break
                if nxt.get("type") == "code":
                    text += "\\n" + (nxt.get("text") or "")
                    j += 1
                    continue
                break
            out.append({"type": "code", "text": text})
            i = j
        return out

    def is_question_or_title(text):
        t = re.sub(r"\\s+", " ", (text or "")).strip()
        if not t:
            return False
        if re.match(r"^\\d+[G]?[.)]\\s*", t, re.I):
            return True
        if t.endswith("?"):
            return True
        # Short title-like headings (not a full answer sentence)
        if len(t) <= 48 and not t.endswith("."):
            return True
        return False

    def runs_are_mono(runs):
        text_runs = [r for r in runs if r.get("type") != "image"]
        if not text_runs:
            return False
        return all(r.get("mono") for r in text_runs if (r.get("text") or "").strip())

    def heading_level(style):
        m = re.match(r"Heading\\s*(\\d+)", style or "", re.I)
        if m:
            return int(m.group(1))
        if style and style.lower() in ("title",):
            return 1
        if style and style.lower() in ("subtitle",):
            return 2
        return None

    def flatten_run_text(runs):
        parts = []
        for r in runs:
            if r.get("type") == "image":
                continue
            parts.append(r.get("text") or "")
        return "".join(parts)

    def p_is_code_style(style):
        return bool(style and re.search(r"code|source|consolas|courier|plaintext|html.?code", style, re.I))

    blocks = []
    body = root.find(W + "body")
    if body is None:
        body = root

    for child in list(body):
        tag = local(child.tag)
        if tag == "p":
            style, is_list, align, indented = p_style(child)
            runs = collect_runs(child)
            text_runs = [r for r in runs if r.get("type") != "image"]
            images = [r for r in runs if r.get("type") == "image"]
            text = flatten_run_text(text_runs)
            if is_junk_text(text) and not images:
                continue
            if not text.strip() and not images:
                blocks.append({"type": "blank"})
                continue
            for img in images:
                blocks.append({"type": "image", "src": img["src"], "alt": img.get("alt") or ""})
            if not text.strip():
                continue
            level = heading_level(style)
            is_diagram = (
                is_ascii_diagram_line(text)
                or is_pattern_output_line(text)
                or is_tree_or_flow_line(text)
                or is_flow_label_line(text)
            )
            code_lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
            all_lines_code = len(code_lines) > 1 and all(is_code_line(ln) for ln in code_lines)
            looks_code = (not is_diagram) and (
                p_is_code_style(style) or is_code_line(text) or runs_are_mono(text_runs) or all_lines_code
            )
            if is_diagram:
                blocks.append({"type": "diagramLine", "text": text.replace("\\r\\n", "\\n")})
            elif level and not looks_code and is_question_or_title(text):
                blocks.append({
                    "type": "heading",
                    "level": min(max(level, 1), 4),
                    "runs": text_runs,
                    "align": align,
                })
            elif level and not looks_code and not is_question_or_title(text):
                # Word heading style on answer prose → keep as normal paragraph
                blocks.append({
                    "type": "paragraph",
                    "runs": text_runs,
                    "align": align,
                    "indent": bool(indented),
                })
            elif is_list and not looks_code:
                blocks.append({
                    "type": "listItem",
                    "ordered": False,
                    "runs": text_runs,
                    "align": align,
                })
            elif style and "quote" in style.lower() and not looks_code:
                blocks.append({"type": "quote", "runs": text_runs, "align": align})
            elif looks_code:
                blocks.append({"type": "codeLine", "text": text.replace("\\r\\n", "\\n")})
            else:
                blocks.append({
                    "type": "paragraph",
                    "runs": text_runs,
                    "align": align,
                    "indent": bool(indented),
                })
        elif tag == "tbl":
            rows = []
            for tr in child.findall(W + "tr"):
                cells = []
                for tc in tr.findall(W + "tc"):
                    cell_paras = []
                    for p in tc.findall(W + "p"):
                        runs = collect_runs(p)
                        t = flatten_run_text(runs)
                        if t.strip():
                            cell_paras.append(t)
                        elif not cell_paras:
                            cell_paras.append("")
                    cells.append("\\n".join(cell_paras) if cell_paras else "")
                if cells:
                    rows.append(cells)
            if rows:
                blocks.append({"type": "table", "rows": rows})

    def split_mixed_code_lines(items):
        """Pull a statement such as print(type(a)) out of the answer around it."""
        out = []
        for b in items:
            if b.get("type") != "paragraph":
                out.append(b)
                continue
            text = "".join((r.get("text") or "") for r in (b.get("runs") or []))
            lines = text.split("\\n")
            if len([ln for ln in lines if ln.strip()]) < 2:
                out.append(b)
                continue
            kinds = []
            for ln in lines:
                st = ln.strip()
                if not st:
                    kinds.append("blank")
                elif is_code_line(st):
                    kinds.append("code")
                else:
                    kinds.append("prose")
            if "code" not in kinds or "prose" not in kinds:
                out.append(b)
                continue
            buf_kind = None
            buf = []
            def flush():
                if not buf or buf_kind is None:
                    return
                chunk = "\\n".join(buf).strip("\\n")
                if not chunk.strip():
                    return
                if buf_kind == "code":
                    out.append({"type": "codeLine", "text": chunk})
                else:
                    out.append({
                        "type": "paragraph",
                        "runs": [{
                            "text": chunk,
                            "bold": False,
                            "italic": False,
                            "underline": False,
                            "mono": False,
                        }],
                        "align": b.get("align") or "left",
                        "indent": False,
                    })
            for ln, kind in zip(lines, kinds):
                if kind == "blank":
                    if buf_kind == "code":
                        buf.append("")
                    continue
                if buf_kind != kind:
                    flush()
                    buf = []
                    buf_kind = kind
                buf.append(ln)
            flush()
        return out

    blocks = split_mixed_code_lines(blocks)

    # Merge consecutive listItems → list; consecutive codeLine → code block
    merged = []
    i = 0
    while i < len(blocks):
        b = blocks[i]
        if b["type"] == "listItem":
            items = []
            while i < len(blocks) and blocks[i]["type"] == "listItem":
                items.append({"runs": blocks[i]["runs"]})
                i += 1
            merged.append({"type": "list", "ordered": False, "items": items})
        elif b["type"] == "codeLine":
            lines = []
            while i < len(blocks) and blocks[i]["type"] == "codeLine":
                lines.append(blocks[i]["text"])
                i += 1
            while i < len(blocks) and blocks[i]["type"] == "blank":
                j = i + 1
                while j < len(blocks) and blocks[j]["type"] == "blank":
                    j += 1
                if j < len(blocks) and blocks[j]["type"] == "codeLine":
                    while i < j:
                        lines.append("")
                        i += 1
                    while i < len(blocks) and blocks[i]["type"] == "codeLine":
                        lines.append(blocks[i]["text"])
                        i += 1
                else:
                    break
            merged.append({"type": "code", "text": "\\n".join(lines)})
        elif b["type"] == "diagramLine":
            lines = []
            while i < len(blocks) and blocks[i]["type"] == "diagramLine":
                lines.append(blocks[i]["text"])
                i += 1
            while i < len(blocks) and blocks[i]["type"] == "blank":
                j = i + 1
                while j < len(blocks) and blocks[j]["type"] == "blank":
                    j += 1
                if j < len(blocks) and blocks[j]["type"] == "diagramLine":
                    while i < j:
                        lines.append("")
                        i += 1
                    while i < len(blocks) and blocks[i]["type"] == "diagramLine":
                        lines.append(blocks[i]["text"])
                        i += 1
                else:
                    break
            merged.append({"type": "diagram", "text": "\\n".join(lines)})
        else:
            merged.append(b)
            i += 1

    def para_text(b):
        return "".join((r.get("text") or "") for r in (b.get("runs") or []))

    def as_list_item_runs(text):
        return {
            "runs": [{
                "text": text,
                "bold": False,
                "italic": False,
                "underline": False,
                "mono": False,
            }],
        }

    def looks_like_bullet_prose(s):
        st = re.sub(r"\\s+", " ", (s or "")).strip()
        if not st or st.endswith(":") or re.match(r"^\\d+[G]?[.)]\\s+", st):
            return False
        if is_code_line(st) or re.search(r"[{};]", st):
            return False
        return 2 <= len(st) <= 90

    def is_tree_node_text(s):
        return bool(re.fullmatch(r"Demo\\d+", (s or "").strip()))

    def attach_tree_nodes_to_diagrams(items):
        """Join Demo1 / arrow / Demo2 lines into one tree (vertical inheritance)."""
        out = []
        i = 0
        while i < len(items):
            b = items[i]
            is_node = b.get("type") == "paragraph" and is_tree_node_text(para_text(b))
            is_diag = b.get("type") == "diagram"
            if not is_node and not is_diag:
                out.append(b)
                i += 1
                continue
            chunk = [b]
            j = i + 1
            while j < len(items):
                nxt = items[j]
                if nxt.get("type") == "blank":
                    look = items[j + 1] if j + 1 < len(items) else None
                    if look and (
                        look.get("type") == "diagram"
                        or (look.get("type") == "paragraph" and is_tree_node_text(para_text(look)))
                    ):
                        chunk.append(nxt)
                        j += 1
                        continue
                    break
                if nxt.get("type") == "diagram" or (
                    nxt.get("type") == "paragraph" and is_tree_node_text(para_text(nxt))
                ):
                    chunk.append(nxt)
                    j += 1
                    continue
                break
            has_diag = any(x.get("type") == "diagram" for x in chunk)
            has_node = any(
                x.get("type") == "paragraph" and is_tree_node_text(para_text(x)) for x in chunk
            )
            if has_diag and has_node and len(chunk) > 1:
                lines = []
                for x in chunk:
                    if x.get("type") == "blank":
                        lines.append("")
                    elif x.get("type") == "diagram":
                        lines.append(x.get("text") or "")
                    else:
                        lines.append(para_text(x))
                out.append({"type": "diagram", "text": "\\n".join(lines)})
                i = j
                continue
            out.append(b)
            i += 1
        return out

    def demo_tokens(line):
        return re.findall(r"Demo\\d+", line or "")

    def node_tokens(line):
        t = (line or "").strip()
        demos = re.findall(r"Demo\\d+", t)
        if demos and re.fullmatch(r"(?:Demo\\d+|\\s)+", t):
            return demos
        if t and re.fullmatch(r"(?:[A-Z][A-Za-z0-9]*)(?:\\s+[A-Z][A-Za-z0-9]*)*", t):
            names = re.findall(r"[A-Z][A-Za-z0-9]*", t)
            if names:
                return names
        return []

    FLOW_ARROWS = "↓↑→←↗↘↙↖"

    def is_flow_arrow_line(s):
        t = (s or "").replace("\\u00a0", " ").replace("\\xa0", " ").replace("\u00a0", " ")
        t = t.replace("\\t", " ").replace("\t", " ").strip()
        # Use box-drawing dash (─), not ASCII "-", so bare operators stay code/text.
        box = "┌┐└┘─│┴┬├┤╭╮╯╰"
        return bool(t) and (not re.search(r"[A-Za-z0-9_\\-+*/%=<>!&|]", t)) and all(
            c in FLOW_ARROWS + box + " " for c in t
        )

    def flow_labels(s):
        raw = (s or "").replace("\\u00a0", " ").replace("\\xa0", " ").replace("\u00a0", " ")
        raw = raw.replace("\\t", "  ").replace("\t", "  ")
        if not raw.strip() or is_flow_arrow_line(raw):
            return []
        parts = re.split(r" {2,}", raw.strip())
        return [re.sub(r" +", " ", p).strip() for p in parts if p.strip()]

    def looks_like_vertical_flow(text):
        lines = [ln for ln in (text or "").split("\\n") if ln.strip()]
        if len(lines) < 3:
            return False
        if re.search(r"[{};]|\\bclass\\s+\\w+\\s*\\{|[├└]──\\s+\\S", text or ""):
            return False
        arrows = sum(1 for ln in lines if is_flow_arrow_line(ln))
        labels = sum(1 for ln in lines if flow_labels(ln))
        return arrows >= 2 and labels >= 2

    def normalize_vertical_flow_diagram(text):
        """Rebuild Word flowcharts. Leading spaces/tabs were for proportional fonts."""
        if not looks_like_vertical_flow(text):
            return None
        lines = [ln for ln in (text or "").split("\\n") if ln.strip()]
        rows = []
        for ln in lines:
            if is_flow_arrow_line(ln):
                rows.append(("arrows", ln.strip()))
                continue
            labs = flow_labels(ln)
            if not labs:
                return None
            rows.append(("labels", labs))
        label_rows = [r[1] for r in rows if r[0] == "labels"]
        if not label_rows:
            return None
        triple_idxs = [i for i, labs in enumerate(label_rows) if len(labs) == 3]
        if any(len(labs) not in (1, 2, 3) for labs in label_rows):
            return None

        if not triple_idxs and all(len(labs) == 1 for labs in label_rows):
            names = [labs[0] for labs in label_rows]
            width = max(len(n) for n in names)
            out = []
            for i, name in enumerate(names):
                out.append(name.center(width).rstrip())
                if i < len(names) - 1:
                    out.append("↓".center(width).rstrip())
            return "\\n".join(out)

        double_idxs = [i for i, labs in enumerate(label_rows) if len(labs) == 2]
        branch_idxs = triple_idxs or double_idxs
        if len(branch_idxs) != 1:
            return None
        ti = branch_idxs[0]
        before = [label_rows[i][0] for i in range(ti)]
        branch = label_rows[ti]
        after = [label_rows[i][0] for i in range(ti + 1, len(label_rows))]
        if not before:
            return None
        gap = 3
        child_line = (" " * gap).join(branch)
        centers = []
        x = 0
        for i, ch in enumerate(branch):
            centers.append(x + len(ch) // 2)
            x += len(ch) + (gap if i < len(branch) - 1 else 0)
        spine = centers[len(centers) // 2] if len(centers) != 2 else (centers[0] + centers[1]) // 2
        labels = before + after
        width = max(
            len(child_line),
            max(len(lab) + max(0, spine - len(lab) // 2) for lab in labels),
            max(centers) + 1,
        )

        def row_chars(pairs):
            row = [" "] * width
            for idx, ch in pairs:
                if 0 <= idx < width:
                    row[idx] = ch
            return "".join(row).rstrip()

        def label_row(lab):
            start = max(0, spine - len(lab) // 2)
            return (" " * start) + lab

        out = []
        for i, lab in enumerate(before):
            out.append(label_row(lab))
            if i < len(before) - 1:
                out.append(row_chars([(spine, "↓")]))
        if len(branch) == 3:
            out.append(row_chars([(centers[0], "↙"), (spine, "↓"), (centers[2], "↘")]))
        else:
            out.append(row_chars([(centers[0], "↙"), (centers[1], "↘")]))
        out.append(child_line)
        if after:
            if len(branch) == 3:
                out.append(row_chars([(centers[0], "↖"), (spine, "↓"), (centers[2], "↙")]))
            else:
                out.append(row_chars([(centers[0], "↘"), (centers[1], "↙")]))
            for i, lab in enumerate(after):
                out.append(label_row(lab))
                if i < len(after) - 1:
                    out.append(row_chars([(spine, "↓")]))
        return "\\n".join(out)

    def diagram_line_kind(line):
        t = (line or "").strip()
        names = node_tokens(t)
        if names:
            return ("nodes", names)
        if t and re.fullmatch(r"[/\\\\|\\s]+", t):
            return ("slashes", t)
        if t and re.fullmatch(r"[↓↑→←↗↘↙↖\\s]+", t):
            return ("arrows", t)
        return ("other", t)

    def layout_parent_children(parent, children):
        gap = 2
        child_line = (" " * gap).join(children)
        centers = []
        x = 0
        for i, ch in enumerate(children):
            centers.append(x + len(ch) // 2)
            x += len(ch) + (gap if i < len(children) - 1 else 0)
        pc = centers[len(centers) // 2] if len(centers) % 2 else (centers[0] + centers[-1]) // 2
        parent_start = max(0, pc - len(parent) // 2)
        width = max(len(child_line), parent_start + len(parent), max(centers) + 1)
        bs = chr(92)

        def row_with(chars):
            row = [" "] * width
            for idx, ch in chars:
                if 0 <= idx < width:
                    row[idx] = ch
            return "".join(row).rstrip()

        parent_line = (" " * parent_start) + parent
        if len(children) == 1:
            return "\\n".join([parent_line, row_with([(pc, "|")]), child_line])
        if len(children) == 2:
            li = (centers[0] + pc) // 2
            ri = (centers[1] + pc) // 2
            return "\\n".join([parent_line, row_with([(li, "/"), (ri, bs)]), child_line])

        ca, cc = centers[0], centers[-1]
        inner_l = pc + (ca - pc) * 3 // 5
        inner_r = pc + (cc - pc) * 3 // 5
        outer_l = pc + (ca - pc) * 9 // 10
        outer_r = pc + (cc - pc) * 9 // 10
        return "\\n".join([
            parent_line,
            row_with([(inner_l, "/"), (pc, "|"), (inner_r, bs)]),
            row_with([(outer_l, "/"), (pc, "|"), (outer_r, bs)]),
            child_line,
        ])

    def normalize_inheritance_diagram(text):
        """Rebuild Word trees. Docx spacing is for proportional fonts and breaks in mono."""
        flowed = normalize_vertical_flow_diagram(text)
        if flowed:
            return flowed
        lines = [ln for ln in (text or "").split("\\n") if ln.strip()]
        if not lines:
            return text
        kinds = [diagram_line_kind(ln) for ln in lines]
        if any(k[0] == "other" for k in kinds):
            return text
        node_rows = [k[1] for k in kinds if k[0] == "nodes"]
        has_slash = any(k[0] == "slashes" for k in kinds)
        has_arrows = any(k[0] == "arrows" for k in kinds)
        if not node_rows:
            return text
        counts = [len(r) for r in node_rows]
        bs = chr(92)

        if all(n == 1 for n in counts) and not has_slash and (has_arrows or len(node_rows) >= 2):
            arrow = "↑" if any(k[0] == "arrows" and "↑" in k[1] for k in kinds) else "↓"
            names = [r[0] for r in node_rows]
            out = []
            for i, name in enumerate(names):
                out.append(name)
                if i < len(names) - 1:
                    out.append("  " + arrow)
            return "\\n".join(out)

        if has_slash and counts == [1, 2]:
            parent, (left, right) = node_rows[0][0], node_rows[1]
            if has_arrows:
                return (
                    "      " + parent + "\\n"
                    "     /     " + bs + "\\n"
                    "    ↓       ↓\\n"
                    "  " + left + "   " + right
                )
            return layout_parent_children(parent, [left, right])

        if has_slash and len(counts) == 2 and counts[0] == 1 and counts[1] >= 3:
            return layout_parent_children(node_rows[0][0], node_rows[1])

        if has_slash and counts == [1, 2, 2]:
            parent = node_rows[0][0]
            left, right = node_rows[1]
            low_l, low_r = node_rows[2]
            return (
                "        " + parent + "\\n"
                "       /     " + bs + "\\n"
                "    " + left + "   " + right + "\\n"
                "      ↓       ↓\\n"
                "    " + low_l + "   " + low_r
            )

        if has_slash and counts == [2, 1]:
            left, right = node_rows[0]
            child = node_rows[1][0]
            return (
                left + "       " + right + "\\n"
                "   " + bs + "         /\\n"
                "    " + bs + "       /\\n"
                "      " + child
            )

        if has_slash and counts == [1, 2, 1]:
            parent = node_rows[0][0]
            left, right = node_rows[1]
            child = node_rows[2][0]
            gap = 4
            child_line = left + (" " * gap) + right
            lc = len(left) // 2
            rc = len(left) + gap + len(right) // 2
            pc = (lc + rc) // 2
            width = max(len(child_line), pc + len(parent) // 2 + 1, len(child) + max(0, pc - len(child) // 2))

            def row_with(chars):
                row = [" "] * width
                for idx, ch in chars:
                    if 0 <= idx < width:
                        row[idx] = ch
                return "".join(row).rstrip()

            return "\\n".join([
                (" " * max(0, pc - len(parent) // 2)) + parent,
                row_with([(pc + (lc - pc) * 3 // 5, "/"), (pc + (rc - pc) * 3 // 5, bs)]),
                child_line,
                row_with([(pc + (lc - pc) * 3 // 5, bs), (pc + (rc - pc) * 3 // 5, "/")]),
                (" " * max(0, pc - len(child) // 2)) + child,
            ])

        return text

    def normalize_diagrams(items):
        out = []
        for b in items:
            if b.get("type") == "diagram":
                nb = dict(b)
                nb["text"] = normalize_inheritance_diagram(b.get("text") or "")
                out.append(nb)
            else:
                out.append(b)
        return out

    def is_soft_chart_label(s):
        st = re.sub(r"\\s+", " ", (s or "")).strip()
        if not st or re.match(r"^\\d+[G]?[.)]\\s+", st) or st.endswith("?"):
            return False
        if st.startswith("//") or st.startswith("@Override"):
            return False
        if st.endswith(":"):
            return False
        if re.search(r"[{};]", st):
            return False
        if st.endswith(".") and len(st) > 20:
            return False
        if len(st) > 60:
            return False
        return True

    def chart_block_text(b):
        if b.get("type") in ("diagram", "code"):
            return b.get("text") or ""
        if b.get("type") == "paragraph":
            return para_text(b)
        return ""

    def is_hard_chart_block(b):
        if b.get("type") == "diagram":
            return True
        t = chart_block_text(b)
        return bool(t) and (
            is_ascii_diagram_line(t)
            or is_tree_or_flow_line(t)
            or is_pattern_output_line(t)
            or is_flow_arrow_line(t)
        )

    def is_soft_chart_block(b):
        t = chart_block_text(b)
        if t.strip() in ("@Override", "this", "super"):
            return True
        return bool(t) and (is_soft_chart_label(t) or is_flow_label_line(t))

    def attach_chart_blocks(items):
        """Keep flowchart labels with their arrows, and tree labels with |-- branches."""
        out = []
        i = 0
        n = len(items)
        while i < n:
            start = False
            if is_hard_chart_block(items[i]):
                start = True
            elif is_soft_chart_block(items[i]):
                j = i + 1
                while j < n and items[j].get("type") == "blank":
                    j += 1
                if j < n and is_hard_chart_block(items[j]):
                    start = True
            if not start:
                out.append(items[i])
                i += 1
                continue
            chunk = []
            j = i
            while j < n:
                b = items[j]
                if b.get("type") == "blank":
                    look = j + 1
                    while look < n and items[look].get("type") == "blank":
                        look += 1
                    if look < n and (is_hard_chart_block(items[look]) or is_soft_chart_block(items[look])):
                        chunk.append(b)
                        j += 1
                        continue
                    break
                if is_hard_chart_block(b) or is_soft_chart_block(b):
                    chunk.append(b)
                    j += 1
                    continue
                break
            if len(chunk) >= 2 and any(is_hard_chart_block(x) for x in chunk):
                lines = []
                for x in chunk:
                    if x.get("type") == "blank":
                        lines.append("")
                    else:
                        lines.append(chart_block_text(x))
                out.append({"type": "diagram", "text": "\\n".join(lines)})
                i = j
                continue
            out.append(items[i])
            i += 1
        return out

    def attach_loose_bullets(items):
        """Turn stray prose next to a Word list into list items (Q2 / Q15)."""
        out = []
        i = 0
        while i < len(items):
            b = items[i]
            nxt = items[i + 1] if i + 1 < len(items) else None
            if b.get("type") == "paragraph" and nxt and nxt.get("type") == "list":
                t = para_text(b)
                if looks_like_bullet_prose(t):
                    nxt = dict(nxt)
                    nxt["items"] = [as_list_item_runs(t)] + list(nxt.get("items") or [])
                    out.append(nxt)
                    i += 2
                    continue
            if b.get("type") == "list" and nxt and nxt.get("type") == "paragraph":
                t = para_text(nxt)
                if looks_like_bullet_prose(t):
                    extra = dict(b)
                    extra["items"] = list(b.get("items") or []) + [as_list_item_runs(t)]
                    out.append(extra)
                    i += 2
                    continue
            out.append(b)
            i += 1
        return out

    def demote_misclassified_code(items):
        """Move prose / type labels out of lone code blocks."""
        out = []
        for b in items:
            if b.get("type") != "code":
                out.append(b)
                continue
            raw_text = b.get("text") or ""
            diagram_lines = [ln for ln in raw_text.split("\\n") if ln.strip()]
            if diagram_lines and all(is_ascii_diagram_line(ln) for ln in diagram_lines):
                out.append({"type": "diagram", "text": raw_text})
                continue
            text = raw_text.strip()
            lines = [ln for ln in text.split("\\n") if ln.strip()]
            if len(lines) != 1:
                out.append(b)
                continue
            line = lines[0].strip()
            demote = False
            if re.fullmatch(
                r"(?:byte|short|int|long|float|double|boolean|char|void|String):",
                line,
                re.I,
            ):
                demote = True
            elif line.endswith(".") and not re.search(r"[{}();=]", line) and re.search(
                r"\\b(is|are|can|uses|use|than|more|less|when|because|while|provides|represents|means|allows|since|therefore)\\b",
                line,
                re.I,
            ):
                demote = True
            if demote:
                out.append({
                    "type": "paragraph",
                    "runs": [{
                        "text": line,
                        "bold": False,
                        "italic": False,
                        "underline": False,
                        "mono": False,
                    }],
                    "align": "left",
                    "indent": False,
                })
            else:
                out.append(b)
        return out

    def stitch_code_across_ellipsis(items):
        """Keep a method snippet together when Word puts ... between its lines."""
        out = []
        i = 0
        while i < len(items):
            b = items[i]
            if b.get("type") != "code":
                out.append(b)
                i += 1
                continue
            text = b.get("text") or ""
            j = i + 1
            def ends_open(chunk):
                last = (chunk or "").rstrip().splitlines()[-1] if (chunk or "").strip() else ""
                return last.split("//", 1)[0].rstrip().endswith("{")
            while ends_open(text) and j < len(items):
                k = j
                while k < len(items) and items[k].get("type") == "blank":
                    k += 1
                if k >= len(items):
                    break
                mid = items[k]
                raw = mid.get("text") or "".join((r.get("text") or "") for r in (mid.get("runs") or []))
                if raw.strip() not in ("...", "…"):
                    break
                n = k + 1
                while n < len(items) and items[n].get("type") == "blank":
                    n += 1
                if n >= len(items) or items[n].get("type") != "code":
                    break
                text = text + "\\n    ...\\n" + (items[n].get("text") or "")
                j = n + 1
            out.append({"type": "code", "text": text})
            i = j
        return out

    merged = stitch_open_code_with_paragraphs(merged)
    merged = stitch_code_sandwiched_paragraphs(merged)
    merged = stitch_code_across_ellipsis(merged)
    merged = peel_sample_output_from_code(merged)
    merged = demote_misclassified_code(merged)
    merged = attach_chart_blocks(merged)
    merged = attach_tree_nodes_to_diagrams(merged)
    merged = normalize_diagrams(merged)
    merged = attach_loose_bullets(merged)
    print(json.dumps(merged, ensure_ascii=True))
`;

function runPython(script, args) {
  const bins = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  let lastError;
  for (const bin of bins) {
    try {
      return execFileSync(bin, ['-c', script, ...args], {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error('Python is required to convert .docx documents');
}

export function extractDocxDocumentBlocks(docxPath, options = {}) {
  const base = path.basename(docxPath, path.extname(docxPath));
  const mediaDir = options.mediaDir ?? path.join(CHAPTERS_DIR, 'media', base);
  const mediaUrlPrefix = options.mediaUrlPrefix ?? `/chapters/media/${encodeURIComponent(base)}`;
  const raw = runPython(EXTRACT_PY, [docxPath, mediaDir, mediaUrlPrefix]);
  return JSON.parse(raw);
}

/** Rough units for flip-page pagination (preserves block boundaries). */
function blockUnits(block) {
  switch (block.type) {
    case 'blank':
      return 0.5;
    case 'heading':
      return 2.5;
    case 'paragraph':
    case 'quote': {
      const text = (block.runs || []).map((r) => r.text || '').join('');
      return Math.max(1.5, Math.ceil(text.length / 110) + (text.match(/\n/g) || []).length * 0.5);
    }
    case 'list':
      return Math.max(1.5, (block.items?.length ?? 1) * 1.5);
    case 'code':
    case 'diagram':
      return Math.max(2.5, Math.ceil((block.text || '').split('\n').length * 1.0));
    case 'table':
      return Math.max(3, (block.rows?.length ?? 1) * 1.5);
    case 'image':
      return 6;
    default:
      return 1.5;
  }
}

const QUESTION_START =
  /^(What|Why|How|When|Where|Who|Which|Can|Could|Does|Do|Is|Are|Will|Would|Should|Explain|Describe|Define|Write|Compare|List|Name|State|Differentiate|Discuss|Outline|Show|Give|Mention|Draw|Convert|Identify|Justify|Illustrate)\b/i;

function blockPlainText(block) {
  if (!block) return '';
  if (block.type === 'code' || block.type === 'diagram') return block.text || '';
  if (block.type === 'list') {
    return (block.items || []).map((item) => (item.runs || []).map((r) => r.text || '').join('')).join(' ');
  }
  return (block.runs || []).map((r) => r.text || '').join('').trim();
}

function isQuestionBlock(block) {
  if (!block || (block.type !== 'heading' && block.type !== 'paragraph')) return false;
  const text = blockPlainText(block);
  const cleaned = text
    .replace(/^\d+[G]?[.)]\s*/i, '')
    .replace(/^G\.\s*/i, '')
    .replace(/\s*Answer\s*:?\s*$/i, '')
    .trim();
  if (!cleaned) return false;
  if (/^\d+[G]?[.)]\s*\S/i.test(text) && (cleaned.endsWith('?') || QUESTION_START.test(cleaned))) {
    return true;
  }
  return cleaned.endsWith('?') && QUESTION_START.test(cleaned);
}

/** Group each question with its following answer blocks until the next question. */
function sectionizeBlocks(blocks) {
  const sections = [];
  let current = [];

  for (const block of blocks) {
    if (isQuestionBlock(block) && current.length > 0) {
      sections.push(current);
      current = [block];
    } else {
      current.push(block);
    }
  }

  if (current.length > 0) sections.push(current);
  return sections;
}

function sectionUnits(section) {
  return section.reduce((sum, block) => sum + blockUnits(block), 0);
}

/**
 * Denser pagination tuned for flip-book pages that can scroll slightly.
 * Keeps each Q + answer together when they fit; avoids orphan questions at page bottoms.
 */
export function paginateDocumentBlocks(blocks, unitsPerPage = 46) {
  const pages = [];
  let current = [];
  let used = 0;
  const sections = sectionizeBlocks(blocks);
  /** If less than this remains, start a new page before the next question section. */
  const minRemainForQuestion = 10;

  const flush = () => {
    if (current.length === 0) return;
    // Drop trailing blanks so pages don't look padded
    while (current.length > 0 && current[current.length - 1].type === 'blank') {
      used -= blockUnits(current[current.length - 1]);
      current.pop();
    }
    if (current.length > 0) pages.push(current);
    current = [];
    used = 0;
  };

  const pushBlocks = (chunk) => {
    for (const block of chunk) {
      const u = blockUnits(block);
      if (current.length > 0 && used + u > unitsPerPage) {
        // Never leave a question heading alone on a page before its code/answer
        const onlyQuestion = current.length === 1 && isQuestionBlock(current[0]);
        if (!onlyQuestion) flush();
      }
      current.push(block);
      used += u;
    }
  };

  for (const section of sections) {
    const total = sectionUnits(section);
    const startsWithQuestion = section.length > 0 && isQuestionBlock(section[0]);

    // Prefer starting a question on a fresh page when remaining space is tiny
    if (
      startsWithQuestion &&
      current.length > 0 &&
      unitsPerPage - used < minRemainForQuestion &&
      total > unitsPerPage - used
    ) {
      flush();
    }

    // Whole section fits on current page
    if (current.length === 0 || used + total <= unitsPerPage) {
      pushBlocks(section);
      continue;
    }

    // Whole section fits on an empty page
    if (total <= unitsPerPage) {
      flush();
      pushBlocks(section);
      continue;
    }

    // Oversized section: keep question + as much answer as fits together first
    flush();
    if (startsWithQuestion && section.length > 1) {
      const question = section[0];
      const rest = section.slice(1);
      current.push(question);
      used = blockUnits(question);
      pushBlocks(rest);
    } else {
      pushBlocks(section);
    }
  }

  flush();
  return pages.length > 0 ? pages : [[]];
}

export function convertDocxDocuments() {
  if (!fs.existsSync(CHAPTERS_DIR)) return [];

  const converted = [];
  const files = fs.readdirSync(CHAPTERS_DIR).filter((f) => f.toLowerCase().endsWith('.docx'));

  for (const filename of files) {
    const docxPath = path.join(CHAPTERS_DIR, filename);
    const base = filename.replace(/\.docx$/i, '');
    const outPath = path.join(CHAPTERS_DIR, `${base}.document.json`);

    let blocks;
    try {
      blocks = extractDocxDocumentBlocks(docxPath);
    } catch (err) {
      console.warn(`Skipping document convert for ${filename}:`, err instanceof Error ? err.message : err);
      continue;
    }

    if (!Array.isArray(blocks) || blocks.length === 0) {
      console.warn(`No document blocks found in ${filename}`);
      continue;
    }

    const pages = paginateDocumentBlocks(blocks);
    const title = base
      .replace(/^\d+[-_.\s]+/, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());

    const payload = {
      title,
      mode: 'document',
      source: filename,
      pageCount: pages.length,
      blocks,
      pages,
    };

    const next = `${JSON.stringify(payload, null, 2)}\n`;
    const prev = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
    if (prev === next) continue;

    fs.writeFileSync(outPath, next, 'utf8');
    converted.push({ filename, outPath, blocks: blocks.length, pages: pages.length });
  }

  return converted;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const converted = convertDocxDocuments();
  console.log(`Converted ${converted.length} document chapter(s)`);
  for (const item of converted) {
    console.log(
      `  ${item.filename} → ${path.basename(item.outPath)} (${item.blocks} blocks / ${item.pages} pages)`,
    );
  }
}
