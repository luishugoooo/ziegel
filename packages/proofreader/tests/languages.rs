use ziegel_proofreader::{Error, Kind, Language, Options, Proofreader};

fn load(tag: &str) -> Proofreader {
    Proofreader::load("data", tag.parse().unwrap())
        .expect("run 'bun setup.ts' in packages/proofreader before the language tests")
}

fn corrections(reader: &Proofreader, examples: &[(&str, &str, &str)]) {
    let mut failures = Vec::new();
    for &(source, original, fix) in examples {
        let found = reader.check(source, &Options::default());
        if !found
            .iter()
            .any(|d| d.original == original && d.suggestions.iter().any(|s| s == fix))
        {
            failures.push(format!(
                "{source:?}: expected {original:?} → {fix:?}, got {found:?}"
            ));
        }
        let mut last = 0;
        for d in &found {
            assert!(d.bytes.start >= last && d.bytes.start < d.bytes.end);
            assert_eq!(source[d.bytes.clone()], d.original);
            assert_eq!(
                String::from_utf16(&source.encode_utf16().collect::<Vec<_>>()[d.utf16.clone()])
                    .unwrap(),
                d.original
            );
            assert!(!d.message.is_empty() && !d.rule.is_empty());
            assert_eq!(d.language, reader.language());
            last = d.bytes.end;
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn clean(reader: &Proofreader, examples: &[&str]) {
    let text = examples.join("\n\n");
    let found = reader.check(&text, &Options::default());
    assert!(found.is_empty(), "Unexpected diagnostics: {found:#?}");
}

#[test]
fn english() {
    let en = load("en");
    corrections(
        &en,
        &[
            ("See the diagram bellow.", "bellow", "below"),
            (
                "The tables in the library lists all entries.",
                "lists",
                "list",
            ),
            ("We sailed down the Rievr.", "Rievr", "River"),
            ("This is an Aemrican study.", "Aemrican", "American"),
            ("There was several reasons.", "was", "were"),
            ("One of the reason is clear.", "reason", "reasons"),
            ("The number of car is growing.", "car", "cars"),
            ("Children is curious.", "is", "are"),
            ("That costs to much.", "to", "too"),
            ("She go to school.", "go", "goes"),
            ("The cat eat fish.", "eat", "eats"),
            ("She have a dog.", "have", "has"),
            ("I seen the results.", "seen", "saw"),
            ("I did not went.", "went", "go"),
            ("Their going to visit.", "Their", "They're"),
            ("this is a test.", "this", "This"),
            ("They is here.", "is", "are"),
            ("I has a cat.", "has", "have"),
            ("He don't know.", "don't", "doesn't"),
            ("The results shows this.", "shows", "show"),
            ("The study show a result.", "show", "shows"),
            ("An university.", "An", "A"),
            ("This is a apple.", "a", "an"),
            ("It took a hour.", "a", "an"),
            ("An MRI and a USB port. A MRI scan.", "A", "An"),
            ("I could of done it.", "could of", "could have"),
            ("Its raining.", "Its", "It's"),
            ("The the answer.", "The the", "The"),
            ("We will recieve the results.", "recieve", "receive"),
            ("🙂 This is teh paper.", "teh", "the"),
            ("I am writting.", "writting", "writing"),
            ("A sentense.", "sentense", "sentence"),
            ("A sentence , with spaces.", " ,", ","),
            ("Hello,world!", ",", ", "),
            ("We agree. this is true.", "this", "This"),
            ("The colour is red.", "colour", "color"),
            ("We need more informations.", "informations", "information"),
            ("There are several reason.", "reason", "reasons"),
            (
                "The number would be decrease soon.",
                "decrease",
                "decreased",
            ),
            ("We can to improve this.", "can to", "can"),
            ("After returning i was tired.", "i", "I"),
            (
                "The basic requirements of today's man has changed.",
                "has",
                "have",
            ),
            (
                "If they really interested in these courses, it's all right.",
                "really interested",
                "are really interested",
            ),
            ("There are two kind of studies.", "kind", "kinds"),
            (
                "They can make a products and sell it.",
                "products",
                "product",
            ),
            ("We have to reduced emissions.", "reduced", "reduce"),
            ("I not sure about it.", "I not", "I am not"),
            ("Teachers is ready to help.", "is", "are"),
            ("Most students agrees with this.", "agrees", "agree"),
            ("I have mad a cake for you.", "mad", "made"),
            ("I'm don with this project.", "don", "done"),
            ("I'd like to her the truth.", "her", "hear"),
            (
                "I will explain my points of views.",
                "points of views",
                "points of view",
            ),
            ("They help they to succeed.", "they", "them"),
            ("I did a mistake yesterday.", "did", "made"),
            ("The plane entered the no fly zone.", "no fly", "no-fly"),
            ("I dont know the docter.", "dont", "don't"),
            ("I dont know the docter.", "docter", "doctor"),
            ("She had listen to the lecture.", "listen", "listened"),
            ("They are suppose to arrive soon.", "suppose", "supposed"),
            ("We use to live there.", "use", "used"),
        ],
    );
    clean(
        &en,
        &[
            "If his Democrat opponent were to be elected, he promised a review.",
            "She is going to classes today.",
            "They gave it to her yesterday.",
            "We have mad respect for their work.",
            "One of the student leaders spoke.",
            "One of the team was ill.",
            "The number of people is growing.",
            "There was lots of rain last week.",
            "There is lots of work to do.",
            "A people is defined by its history.",
            "The change led to much debate.",
            "These are well known.",
            "The annual survey also revealed a trend.",
            "A Bronze Age settlement was found.",
            "The team visited Shenzhen and spoke with Kori Schulman.",
            "They heard a loud bellow.",
            "We can reindex the archive after preprocessing.",
            "I am not sure about it. This will give rise to a clear view.",
            "This casts doubt on the claim. An organism's cells then metabolize the compounds.",
            "The state of the art machine learning models are used in practice.",
            "A control group of students. I saw it work. We made it work.",
            "The results show a clear effect. She walks home. They walk home.",
            "A control group is required. The research questions are listed below.",
            "We require that he go home. Does she have a pen? She doesn't know.",
            "She had had enough. We know that that is true.",
            "A university and an apple. An hour and an honest attempt.",
            "An MRI and a USB port. The data are clear.",
            "The study design was robust. The experiments were conducted carefully.",
            "We used a state-of-the-art method. See Fig. 2 and Smith et al. (2022).",
            "Ziegel supports Typst, Markdown, and PDF files.",
            "See https://example.org/teh and test@example.com or @smith2022.",
            "An infected individual in group may pass to the infectious group.",
            "The unobservable mesoscale vortices and upwelling show cytochemistry.",
            "Discretization, combinatorics, multiscale modeling, and desynchronization are standard.",
            "The brain's ability to communicate and the ability to synchronize remain open questions.",
            "The applicability of such systems to mature industrial applications is well known.",
            "These may include customary law, conventions, and treaties.",
        ],
    );
    let mut options = Options::default();
    let text = "Habermass’s work on self-atention.";
    options.vocabulary.insert("Habermass");
    let hits = en.check(text, &options);
    assert_eq!(
        hits.iter().map(|d| d.original.as_str()).collect::<Vec<_>>(),
        ["atention"]
    );
    assert_eq!(hits[0].kind, Kind::Spelling);
}

#[test]
fn british_spelling() {
    let gb = load("en-GB");
    clean(&gb, &["The colour of the centre is grey."]);
    corrections(&gb, &[("The color is red.", "color", "colour")]);
}

#[test]
fn german() {
    let de = load("de-DE");
    corrections(
        &de,
        &[
            (
                "Wir haben keine vollständige Übersetzungen.",
                "vollständige",
                "vollständigen",
            ),
            ("Die neue Ergebnisse sind da.", "neue", "neuen"),
            ("Das ist eine grosse Stadt.", "grosse", "große"),
            ("Ich ist hier.", "ist", "bin"),
            ("Du geht ins Haus.", "geht", "gehst"),
            ("Er haben Zeit.", "haben", "hat"),
            ("Wir geht zur Schule.", "geht", "gehen"),
            ("Die Kinder spielt im Garten.", "spielt", "spielen"),
            ("Das ist ein gute Idee.", "ein", "eine"),
            ("Der Auto fährt.", "Der", "Das"),
            ("Das ist eine Haus.", "eine", "ein"),
            ("Ich habe ein Hund.", "ein", "einen"),
            ("Ich gehe mit den Auto.", "den", "dem"),
            ("Ich glaube das er recht hat.", "glaube das", "glaube, dass"),
            ("Seit ihr bereit?", "Seit", "Seid"),
            ("Das ist ein fehler.", "fehler", "Fehler"),
            ("Das ist ein Beispil.", "Beispil", "Beispiel"),
            (
                "Die Aggregatszustände ändern sich.",
                "Aggregatszustände",
                "Aggregatzustände",
            ),
            ("Die Studie ist ist wichtig.", "ist ist", "ist"),
            ("Das ist gut. wir gehen.", "wir", "Wir"),
            (
                "Es ist nicht Sommer sondern Winter.",
                "Sommer sondern",
                "Sommer, sondern",
            ),
            ("Ich mache meine Urlaub.", "meine", "meinen"),
            (
                "Sie begegnen Probleme bei der Arbeitssuche.",
                "Probleme",
                "Problemen",
            ),
            ("Wir arbeiten im Praxis.", "im", "in der"),
            ("Mein Zukunft ist ein leerer Blatt.", "Mein", "Meine"),
            ("Mein Zukunft ist ein leerer Blatt.", "leerer", "leeres"),
            ("Sie verbessern ihr eigene Leben.", "eigene", "eigenes"),
            ("Nehmen wir zum Beispiel die Müttern.", "Müttern", "Mütter"),
            (
                "Um genau das herauszubekommen diskutieren zwei Experten.",
                "herauszubekommen diskutieren",
                "herauszubekommen, diskutieren",
            ),
            ("Ich werde eine pause machen.", "pause", "Pause"),
            ("Das alter ist mir egal.", "alter", "Alter"),
            ("Ich Habe deinen Joghurt gegessen.", "Habe", "habe"),
            (
                "Ich finde, wir haben zuviel eingekauft.",
                "zuviel",
                "zu viel",
            ),
            (
                "Diese drei Leidenschaften hat die Menschheit verändert.",
                "hat",
                "haben",
            ),
            ("Eltern habe nicht nur Pflichten.", "habe", "haben"),
            (
                "Ich möchte eine gute Dolmetscherin werde.",
                "werde",
                "werden",
            ),
            (
                "Sie haben zwischen Frauen und Männer gekämpft.",
                "Männer",
                "Männern",
            ),
            ("Meine Meinung nach stimmt das.", "Meine", "Meiner"),
            (
                "Das ist das Problem von jeden, nicht von ihm.",
                "jeden",
                "jedem",
            ),
            ("Sehr geehrt Damen und Herren!", "geehrt", "geehrte"),
            (
                "Viele Menschen die Wissenschaft studieren, arbeiten hier.",
                "Menschen",
                "Menschen,",
            ),
        ],
    );
    clean(
        &de,
        &[
            "Im August 1969 schaffte Papst Paul VI. die Todesstrafe ab.",
            "Diesen Stoff hat der Nürnberger als Vorlage genutzt.",
            "Die Arbeitswelt und die Politik hat der Fußball als Laboratorium genutzt.",
            "Die Optimierung eines Hybridsystems bestehend aus Photovoltaikmodulen funktioniert.",
            "Anstatt einen Brief zu schreiben, könntest du anrufen.",
            "Ich weiß nicht, wie das gehen soll.",
            "Sein lange Zeit vernachlässigtes Werk wurde wiederentdeckt.",
            "Sie profitierte von Beziehungen, die ihr vertrauliche Informationen lieferten.",
            "Doch wurde das Problem erst publik, nachdem die Behörde die Welt gewarnt hatte.",
            "Der Beitrag untersucht das technologische und kommunale Modell.",
            "Ich möchte mir ein Jahr Zeit lassen.",
            "Gibt es nur einen Typ von Menschen?",
            "Du kannst mir doch eine Ansichtskarte schicken.",
            "Uns wird beigebracht, dass es doch die Möglichkeiten gibt.",
            "Die Validierung, die Hörbarkeit und der Symbolismus sind wichtig.",
            "Für Familien ist es besser, Aktivitäten ohne Auto zu suchen.",
            "Wird man den Rest des Lebens das Gefühl haben, dass es stimmt?",
            "Mit den Konsequenzen konnte der Täter aber in der Zukunft reagieren.",
            "Das Abkommen wird den Handel verändern.",
            "Ihr waren die Regeln bekannt.",
            "Das System wird geprüft werden.",
            "Wir besuchten Hong Kong.",
            "Die neue Studie liegt vor.",
            "Es sind jedoch die nationalen und lokalen Regeln, die zählen.",
            "Die Architektur, Bildkünste und -medien sowie Vertreter:innen der Forschung sind beteiligt.",
            "Ihr gelangen immer wieder wundervolle Fotografien.",
            "Das Ausländerstudium und der Leistungssport wurden gefördert.",
            "Das ist ein Haus. Ich glaube, dass er recht hat.",
            "Die Ergebnisse zeigen einen deutlichen Unterschied.",
            "Die Kinder spielen im Garten. Das ist eine gute Idee.",
            "Die Frau arbeitet. Das Mädchen liest ein Buch.",
            "Wir wollen heute ins Kino gehen. Ich kann es machen.",
            "Die Ergebnisse der Studie sind interessant. Ich bin seit gestern hier.",
            "Seit ihr hier seid, ist alles besser. Ihr seid zu Hause.",
            "Die Wissenschaftler haben die Daten ausgewertet.",
            "Das ist ein Forschungsprojekt. Das Buch, das ich lese, ist gut.",
            "Der Frau gefällt das. Ich habe einen Hund.",
            "Es verbleiben jedoch viele allgemeingültige Eigenschaften.",
            "Geodaten, Molekulargenetik, Phonologie, Spektrogramm und Mikroskopie sind Fachbegriffe.",
            "Die Formalwissenschaft untersucht gegenkulturellen Einfluss und antimikrobiell wirksame Stoffe.",
            "Ich wünsche mir eine Uhr und mache mir Gedanken.",
            "Ich wünsche ihrer Familie viel Gesundheit.",
            "Sie hätten ein besserer Mensch sein können?",
            "Im großen Ganzen hat der Feminismus den Frauen genützt.",
            "In den letzten Jahren hat der Anteil stark zugenommen.",
            "Zum Beispiel hat ein Abschluss viel Wert.",
            "Es gibt fachliche Überschneidungen u. a. mit der Soziologie.",
            "Sie richten Maßnahmen aus, um der Gefahr von Haftungsklagen vorzubeugen.",
            "Der Wald ist Lebensraum für die Tier- und Pflanzenwelt.",
        ],
    );
}

#[test]
fn french() {
    let fr = load("fr");
    corrections(
        &fr,
        &[
            ("A partir de demain, nous partons.", "A", "À"),
            ("A la fin du mois, il arrive.", "A", "À"),
            ("Il a crée une entreprise.", "crée", "créé"),
            ("Je n’ai pas trouver la page.", "trouver", "trouvé"),
            ("Il ferme l’œil et ouvre l'oeil.", "oeil", "œil"),
            ("Je suis un étudiamt.", "étudiamt", "étudiant"),
            ("Ils est ici.", "est", "sont"),
            ("Les enfant jouent dans le jardin.", "enfant", "enfants"),
            ("Les enfants mange des pommes.", "mange", "mangent"),
            ("Il faut que je fais ce test.", "fais", "fasse"),
            ("Je vais a Paris.", "a", "à"),
            ("Je mange un pomme.", "un", "une"),
            ("Nous sommes content.", "content", "contents"),
            ("Il y a un erreur.", "un", "une"),
            ("Je suis aller au cinéma.", "aller", "allé"),
            ("Il y a  deux espaces.", "  ", " "),
            ("Je vais à la la maison.", "la la", "la"),
            (
                "L’e\u{301}tude est utile. Une erreur d’orthografe.",
                "orthografe",
                "orthographe",
            ),
            ("Je viens de y aller.", "de y", "d'y"),
            ("Qu'est-ce que s'est passé ?", "que", "qui"),
            (
                "Elle est également l'actrice à avoir reçu le prix de la meilleur actrice.",
                "meilleur",
                "meilleure",
            ),
            (
                "Condamné à une peine de prison, ils vont partir.",
                "Condamné",
                "Condamnés",
            ),
            ("Il a choisit cette option.", "choisit", "choisi"),
            ("La famille rentre au Pays-Bas.", "au", "aux"),
            (
                "L'énergie mécanique étant crée, le moteur tourne.",
                "crée",
                "créée",
            ),
            (
                "Les joueurs sont tout d'abord malmené pendant le match.",
                "malmené",
                "malmenés",
            ),
            (
                "Le développement du tourisme estivale progresse.",
                "estivale",
                "estival",
            ),
            (
                "Les méthodes ont évoluées dans le temps.",
                "évoluées",
                "évolué",
            ),
            ("Tout les résultats sont prêts.", "Tout", "Tous"),
            ("Ce arbre est grand.", "Ce", "Cet"),
            ("Sa étude est terminée.", "Sa", "Son"),
            ("Si il vient, nous partirons.", "Si il", "S'il"),
            (
                "Je l'ai vu un quart-d'heure hier.",
                "quart-d'heure",
                "quart d'heure",
            ),
        ],
    );
    clean(
        &fr,
        &[
            "C'est sous-entendre que la responsabilité publique peut agir.",
            "L'outil des organisations que nous avons développé mesure cet écart.",
            "Ce forfait comprend une wifi rapide et la fibre.",
            "Ce hasard et sa hausse restent inexpliqués.",
            "Ce qui nous fait rire est simple.",
            "Son importance est évidente.",
            "La France et la Chine avaient signé un accord.",
            "Le rapport précise que la méthode et la procédure sont liées.",
            "Cet outil pourrait constituer une large utilisation et une nécessaire continuité.",
            "Je suis fâchée, mais le modèle acoustique reste précis.",
            "Une représentation prenant en compte les dimensions sociale, politique et symbolique.",
            "La physique ainsi que la neuropsychologie sont utilisées en neurosciences.",
            "Les enfants jouent dans le jardin. L’étude est intéressante.",
            "La figure 2 montre que les données sont correctes.",
            "Voir https://example.com et le texte suivant.",
            "La méthode est décrite par Dupont et al. (2022).",
            "Nous avons analysé les résultats de cette expérience.",
            "Nous nous sommes rencontrés. C’est une bonne idée.",
            "Je vais à Paris. Les résultats montrent une différence significative.",
            "L’e\u{301}tude est inte\u{301}ressante.",
            "Au niveau de ces frontières se produisent de nombreux phénomènes géologiques.",
            "Il s'agit d'expliquer les mécanismes par lesquels sont produites les richesses.",
            "L'hydrogénase, l'uricase et l'osmorégulation sont étudiées en biologie.",
            "Les Éléments Traces Métalliques ont été mesurés.",
            "C'est dans cette optique que j'ai entrepris le développement d'une interface.",
            "Le végétal a une place dans la réflexion sur notre habitat.",
        ],
    );
}

#[test]
fn language_selection_is_explicit() {
    assert_eq!(" en_gb ".parse::<Language>().unwrap(), Language::EnglishGb);
    assert_eq!("DE".parse::<Language>().unwrap(), Language::German);
    assert_eq!("fr-FR".parse::<Language>().unwrap(), Language::French);
    assert!(matches!(
        "es".parse::<Language>(),
        Err(Error::UnsupportedLanguage(_))
    ));
    assert!(matches!(
        Proofreader::load("missing-packs", Language::EnglishUs),
        Err(Error::Load { .. })
    ));
}

#[test]
fn german_inflection_and_clause_boundaries() {
    let de = load("de");
    let options = Options::default();
    let mut failures = Vec::new();
    for (source, corrected) in [
        (
            "Ich wohne mit meine Eltern.",
            "Ich wohne mit meinen Eltern.",
        ),
        ("Ich fahre mit diesen Zug.", "Ich fahre mit diesem Zug."),
        ("Sie spielt mit den Kinder.", "Sie spielt mit den Kindern."),
        (
            "Er spricht mit den Freunde.",
            "Er spricht mit den Freunden.",
        ),
        ("Wir arbeiten mit Kinder.", "Wir arbeiten mit Kindern."),
        ("Das ist ein kleines Hund.", "Das ist ein kleiner Hund."),
        ("Das ist ein guter Buch.", "Das ist ein gutes Buch."),
        ("Wir leben im neues Haus.", "Wir leben im neuen Haus."),
        ("Mit freundliche Grüßen", "Mit freundlichen Grüßen"),
        ("Ich habe eine neues Auto.", "Ich habe ein neues Auto."),
        ("Das Dach des Haus ist rot.", "Das Dach des Hauses ist rot."),
        ("Ich kenne einen Student.", "Ich kenne einen Studenten."),
        ("Das ist für ihm.", "Das ist für ihn."),
        ("Ich helfe dich.", "Ich helfe dir."),
        ("Sie dankt ihren Vater.", "Sie dankt ihrem Vater."),
        ("Wir besuchen ihm.", "Wir besuchen ihn."),
        ("Kommst du mit mich?", "Kommst du mit mir?"),
        ("Heute geht ich nach Hause.", "Heute gehe ich nach Hause."),
        (
            "Ich weiß, dass du heute kommt.",
            "Ich weiß, dass du heute kommst.",
        ),
        ("Sie bleibt weil es regnet.", "Sie bleibt, weil es regnet."),
        (
            "Wenn ich Zeit habe gehe ich schwimmen.",
            "Wenn ich Zeit habe, gehe ich schwimmen.",
        ),
        (
            "Sie kommt um uns zu helfen.",
            "Sie kommt, um uns zu helfen.",
        ),
        (
            "Ich weiß nicht wann er kommt.",
            "Ich weiß nicht, wann er kommt.",
        ),
    ] {
        let found = de.check(source, &options);
        if !found.iter().any(|d| {
            let mut s = source.to_owned();
            d.apply(&mut s, 0) && s == corrected
        }) {
            failures.push(format!("{source} → {corrected} {found:?}"))
        }
        let remaining = de.check(corrected, &options);
        if !remaining.is_empty() {
            failures.push(format!("{corrected}: {remaining:?}"))
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
    clean(
        &de,
        &[
            "Das Gefühl, dass etwas fehlt, bleibt.",
            "Er versucht zu arbeiten und sich um seine Kinder zu kümmern.",
            "Ich glaube, dass ich lernen, aber auch arbeiten werde.",
            "Sind diese technischer Natur?",
            "Er möchte ein Kriminalist sein.",
            "Wir haben das Problem, dass Zeit fehlt.",
            "Das ist eine gute Idee, um den Kindern zu helfen.",
            "Sie hat dem Kind geholfen.",
            "Heute hat der Mann Zeit.",
            "Diese Bücher lese ich oft.",
            "Das sind Kinder, die neue Bücher lesen.",
            "Die Menschen, die gute Arbeit leisten, sind zufrieden.",
            "Ihr alter Job war gut.",
            "Meine Frau und ich kommen morgen.",
            "Die Mehrheit der Mitglieder stimmen zu.",
            "Die Bücher der Frau sind neu.",
            "Das Kind wird glücklich sein.",
            "Es ist ein guter Tag für mich.",
            "Sie vertritt eine Gruppe von Frauen.",
            "Wenn wir kommen können, melden wir uns.",
            "Er weiß, dass ich da bin und dass wir bleiben.",
            "Es wird während der Fahrt nicht regnen.",
            "Wir sollten nicht zu lange Vorträge halten.",
            "Er kommt nur wenn nötig.",
            "Wir sehen uns um ein Uhr.",
            "Wir blieben dieses Jahr zu Hause.",
            "Ich habe keine Zeit für mir unbekannte Menschen.",
        ],
    );
}

#[test]
fn academic_spelling_preserves_neighbouring_errors() {
    for (tag, valid, repairs) in [
        (
            "en",
            &[
                "Escherichia coli and Drosophila melanogaster are model organisms.",
                "A phylogenetic study of biogeography was pre-registered.",
                "The detector operates at 5 GHz and 400 nm.",
                "The term comes from λόγος lógos.",
                "In vitro studies and a priori assumptions matter.",
                "We followed Smythe et al. (2022).",
            ][..],
            &[
                (
                    "We measured 500 nm in the experiement.",
                    "experiement",
                    "experiment",
                ),
                (
                    "The phylogeneitc data were processed.",
                    "phylogeneitc",
                    "phylogenetic",
                ),
                ("The word τέχνη appears in the artcle.", "artcle", "article"),
                ("Smythe (2023) found teh problem.", "teh", "the"),
            ][..],
        ),
        (
            "de",
            &[
                "Die Neurobiologie und die Geowissenschaften sind verwandt.",
                "Die Fragmenttheorie wurde diskutiert.",
                "Wir messen 200 nm in 3 min.",
                "Der Begriff kommt von ψυχή psychḗ.",
                "Die Arbeits- und Studienreisen waren lang.",
            ][..],
            &[
                (
                    "Die Neurobiolgoie ist spannend.",
                    "Neurobiolgoie",
                    "Neurobiologie",
                ),
                (
                    "Die Geowissenscaften sind spannend.",
                    "Geowissenscaften",
                    "Geowissenschaften",
                ),
                (
                    "Das Forschungprojekt ist neu.",
                    "Forschungprojekt",
                    "Forschungsprojekt",
                ),
                ("Wir messen 200 nm im Labr.", "Labr", "Labor"),
            ][..],
        ),
        (
            "fr",
            &[
                "Le traitement dure 10 min à 37 °C.",
                "La surface est hydrophobe et oléophile.",
                "Nous avons étudié Solanum tuberosum.",
                "La racine grecque ὕδωρ / hýdōr signifie « eau ».",
            ][..],
            &[
                (
                    "Le traitement dure 10 min dans un laboratoir.",
                    "laboratoir",
                    "laboratoire",
                ),
                (
                    "Le système fonctionne à 100 Hz avec une erreure.",
                    "erreure",
                    "erreur",
                ),
            ][..],
        ),
    ] {
        let reader = load(tag);
        clean(&reader, valid);
        corrections(&reader, repairs);
    }
}

#[test]
fn productive_compounds_preserve_linking_and_case_repairs() {
    let de = load("de");
    clean(
        &de,
        &[
            "Die Gruppenarbeit ist schwierig.",
            "Die Projektarbeit ist fertig.",
            "Das Möbelstück ist neu.",
            "Das Lebensmittel ist gut.",
        ],
    );
    corrections(
        &de,
        &[
            (
                "Die Gruppearbeit ist schwierig.",
                "Gruppearbeit",
                "Gruppenarbeit",
            ),
            (
                "Die Projektsarbeit ist fertig.",
                "Projektsarbeit",
                "Projektarbeit",
            ),
            ("Das Möbelsstück ist neu.", "Möbelsstück", "Möbelstück"),
            ("Das lebensmittel ist gut.", "lebensmittel", "Lebensmittel"),
        ],
    );
}

#[test]
fn precision_and_recall_improvements() {
    let en = load("en");
    clean(
        &en,
        &[
            "Three times is a charm, and five years is a long time.",
            "Ten dollars is too much for a coffee.",
            "If the system were faster, users would notice.",
            "Pope Paul VI visited the cathedral.",
            "Mongolia under the Bogd Khaan declared independence.",
            "This offers you a lot more possibilities.",
            "An information system needs clear documentation.",
            "The data we have suggest a pattern.",
            "What they did took hours.",
            "What it is depends on context.",
            "The person I spoke to told me everything.",
            "The method we use to solve this problem is fast.",
            "The fossils found there long ago were intact.",
            "The majority of students are ready.",
            "This is a mergers and acquisitions firm.",
            "We need a further more detailed analysis.",
            "A US-based survey, a UK-based team, an EU-wide rule, a UN-led mission, and an OLS-based model.",
            "A U-turn, an X-ray, an F-test, a t-test, a y-axis, an x-axis, an R-squared value, and a U.S. court.",
            "An MSc student and a PhD candidate analyzed an fMRI dataset.",
            "The median respondent differs from the baseline, a group difference that is confirmed by a test.",
            "We fit a regression model that predicts a treatment effect that increases a sample size that grows.",
            "That is a group difference that we observed and a survey question which asks about norms.",
            "The estimand, confounders, regressors, endogeneity, exogeneity, and stationarity are discussed.",
            "Structural underreporting, overfitting, misspecification, nonstationarity, identifiability, and jittered points appear.",
            "Where A is regressed on B, let A and B be two quantum systems, and believe both A and not-B.",
            "They could change G to A mutations and used a months- or years-long study.",
            "He joined an élite academy, and Georges Lemaître and André-Marie Ampère studied naïve models.",
            "Muhammad ibn Musa al-Khwarizmi, Mondino de Luzzi, and the Bernstein-von Mises theorem are cited.",
            "These energy sources and these interviewer effects include feedback processes.",
            "Can machines think? The study of why things occur is called etiology.",
            "A quantum particle like an electron can be described, and a wide range of other observations reinforce this.",
            "One common error that results is selection bias, and this requires that the jury ignore irrelevant features.",
            "This helps separate the model building, and the motions of the stars, planets, and the moon are recorded.",
            "The six base cosmological parameters and one of the first direct images of a black hole were analyzed.",
            "We proved that unobservable mental processes were outside empirical science, and that trials are independent.",
            "Human rights remain a central focus in international relations, and there is grounds to believe it.",
            "The probability amplitude is i/2, and the computable, customizable, frequentist, and unbiasedness properties hold.",
            "Representativeness, organoids, lentivirus, adenovirus, and microbiome studies use proto-scientists and thermo-dynamics.",
        ],
    );
    corrections(
        &en,
        &[
            ("This is an US-based study.", "an", "a"),
            ("We took a X-ray scan.", "a", "an"),
            ("He made an U-turn there.", "an", "a"),
            ("They ran a F-test on it.", "a", "an"),
            ("Plot it on an y-axis.", "an", "a"),
            ("It is an U.S. survey.", "an", "a"),
            (
                "The study show that the results are clear.",
                "show",
                "shows",
            ),
            ("The results shows that we are right.", "shows", "show"),
            (
                "The estimate is independent from local humidity.",
                "from",
                "of",
            ),
            ("The group will focus in coastal erosion.", "in", "on"),
            (
                "We found underreproting in the data.",
                "underreproting",
                "underreporting",
            ),
            ("We focussed on modelled outcomes.", "focussed", "focused"),
            ("We focussed on modelled outcomes.", "modelled", "modeled"),
            (
                "This alterative mechanism is plausible.",
                "alterative",
                "alternative",
            ),
            ("I dont think so.", "dont", "don't"),
            ("Several students was late.", "was", "were"),
            ("They needs money for this project.", "needs", "need"),
            ("We need to wrote a summary.", "wrote", "write"),
            (
                "Please paste the list to sent them invitations.",
                "sent",
                "send",
            ),
            ("I didn't saw that coming.", "saw", "see"),
            ("Cars will be took to the garage.", "took", "taken"),
            ("She has eat the lunch.", "eat", "eaten"),
            ("It will help they to succeed.", "they", "them"),
            ("It must be greater that 10 meters.", "that", "than"),
            (
                "The signal becomes more stronger here.",
                "more stronger",
                "stronger",
            ),
            ("Please uninstall this tools.", "this", "these"),
            ("Is there too many people here?", "Is", "Are"),
            ("They use there idea for the report.", "there", "their"),
            ("This will effect our plans.", "effect", "affect"),
            ("We'Re ready to start.", "We'Re", "We're"),
        ],
    );

    let de = load("de");
    clean(
        &de,
        &[
            "Es wird einen Termin geben, an dem Industrieländer sich gegenseitig befragen können.",
            "Das ist bei den geringer Qualifizierten oft anders.",
            "Das ist meiner Meinung nach ein großes Thema.",
            "Sie ist ihrer Meinung nach eine männliche Frau.",
            "Der Song erreichte die Top 50 im August.",
            "Du sollst jeden Tag das Wasser und Futter wechseln.",
            "Die Studenten müssen, um ihre Sprachkompetenz zu verbessern, außerhalb der Universität die Sprache in der Praxis üben.",
            "Da diese Abschlüsse die größten Anzahlen an Studenten anziehen, steigt die Nachfrage.",
            "Man weiß, da für viele Frauen Vergewaltigung die allergrößte Gefahr ist.",
            "Papst Paul VI. die Reise antrat.",
            "Es gibt einen großen Unterschied.",
            "Doch es wurden auch starke Reduzierungen gemeldet.",
            "Der 10-wöchige Kurs war sehr hilfreich.",
            "Das Spar- und Anlagekonto wurde eröffnet.",
            "Wir müssen in der Lage sein, ihnen gleichzukommen.",
            "Die Fortbewegungsparameter und das grabungsbedingte Material wurden geprüft.",
            "Das wegwerfbare Gerät nutzt eine Metropolregion als Beispiel.",
            "Sie ist in die Politik gegangen.",
            "Das ist ein Schritt in die Zukunft.",
            "Ich weiß, dass das Zeit braucht.",
            "Die Studie, in der Forscher die Daten analysieren, zeigt Fortschritte.",
            "Der Lehrer lässt die Kinder die Aufgaben lösen.",
            "Wir sind hier und arbeiten.",
            "Weil Menschen nämlich Fehler machen, prüfen wir alles.",
            "Einer sucht nach Lösungen.",
            "Diese Methode verwenden viele Forscher.",
            "Diese Tradition besteht in vielen Ländern.",
            "Die Drüsen sondern Sekret ab.",
            "Der Begriff hat zwei Bedeutungen:\n\nein politisches System.",
            "Die kath. Moraltheologie und die ev. theologische Ethik sind Teilgebiete.",
            "Ein Beispiel sind alternative Proteine, und ihr entsprechen religiöse Konzepte.",
            "Vorländer findet dies wichtig, und Demos stand für die Gemeinschaft.",
            "Die eigenen Regierungsziele kann während der Dauer der Legislaturperiode eine Partei verfolgen.",
            "Die Regeln sollten verwirklicht werden sollen.",
            "Die Statistik und die aus ihr abgeleitete Analyse gewinnen an Bedeutung.",
            "Eine spezielle Form des Klima\u{00AD}wandels sind abrupte Wechsel.",
            "Die Bürger sollen mitbestimmen und mitentscheiden können.",
            "Sie prüfen, wodurch auf lange Sicht die Qualität höher sei und inwieweit Veränderungen die Entstehung beeinflussen.",
            "Aus Perspektive der Geschichte wird der industriellen Revolution eine Bedeutung zugeschrieben.",
            "Dies ist ein Prozess, bei dem Lichtenergie, meistens Sonnenlicht, genutzt wird.",
            "Das ist eine Pseudowissenschaft – während die Astronomie auf empirischer Basis arbeitet.",
        ],
    );
    corrections(
        &de,
        &[
            ("Das ist ein leerer Blatt.", "leerer", "leeres"),
            ("Das ist mein eigener Haus.", "eigener", "eigenes"),
            ("Ich studiere die Ingenieurstudium.", "die", "das"),
            ("Meine Meinung nach ist das richtig.", "Meine", "Meiner"),
            ("Wegen seine Arbeit kommt er spät.", "seine", "seiner"),
            ("Er kann nicht kommt.", "kommt", "kommen"),
            ("Sie blieb im Büro aber er ging früh.", "Büro", "Büro,"),
            (
                "Viele Menschen die Wissenschaft studieren, arbeiten im Labor.",
                "Menschen",
                "Menschen,",
            ),
            ("Er arbeitet hart um das herauszubekommen.", "hart", "hart,"),
            ("Liebe Gruße aus Berlin!", "Gruße", "Grüße"),
            (
                "Die Divversität der Proben ist hoch.",
                "Divversität",
                "Diversität",
            ),
            (
                "Das paälolithische Werkzeug ist alt.",
                "paälolithische",
                "paläolithische",
            ),
            (
                "Als Erweitetung der Theorie gilt das Modell.",
                "Erweitetung",
                "Erweiterung",
            ),
            (
                "Das Studium im Hauatfach Psychologie dauert lange.",
                "Hauatfach",
                "Hauptfach",
            ),
            (
                "Die Spieeltheorie erklärt dieses Verhalten.",
                "Spieeltheorie",
                "Spieltheorie",
            ),
            (
                "Sie wollen die Theorie praktisieren.",
                "praktisieren",
                "praktizieren",
            ),
        ],
    );

    let fr = load("fr");
    clean(
        &fr,
        &[
            "Les voiles ne sont pas représentées dans cette peinture.",
            "C'est pourquoi nous utilisons le wifi au bureau.",
            "C'est aller trop vite en besogne.",
            "Voici l'outil des organisations que nous avons développé.",
            "Le St Louis Post Dispatch l'a publié hier.",
            "Ce livre est devenu une référence.",
            "Il est arrivé la semaine dernière.",
            "Il s'est posé la question.",
            "Tout ce qu'il a finit par disparaître.",
            "Il aime avant tout les livres.",
            "Ce yoga est très relaxant.",
            "Réunis à Paris, la France et le Japon ont signé l'accord.",
            "La dernière fois que j'ai vu ce film, il pleuvait.",
            "Exemples :\n\nun système d'apprentissage automatique.",
            "Le texte constitutionnel français a plusieurs caractéristiques.",
            "Le changement provoqué par les activités humaines a des conséquences.",
            "La Constitution va lui assurer une forme de stabilité.",
            "Le texte est contrôlé une fois qu'il a commencé à produire des effets.",
            "Il faut comparer la ou les tâche(s) cible(s) en les représentant simplement.",
            "La distribution de y connaissant x et les valeurs de Y sont estimées.",
            "Ni le nombre ni la nature de ces groupes n'aient été prédéterminés.",
            "Le meilleur estimateur du numéro en cours ne dépend pas de certaines séries.",
            "Cet énoncé est à la fois formel et matériel, et comble une large part de l'écart.",
            "Cette approche fait partie des neuf arts majeurs et propose une interprétation « logique » des probabilités indépendante du contexte.",
        ],
    );
    corrections(
        &fr,
        &[
            ("Le rapport reste disponible a la bibliothèque.", "a", "à"),
            ("Nous évaluerons si il faut continuer.", "si il", "s'il"),
            ("Elle a choisit ce modèle.", "choisit", "choisi"),
            (
                "Les méthodes ont évoluées depuis dix ans.",
                "évoluées",
                "évolué",
            ),
            ("Nous allons au Pays-Bas demain.", "au", "aux"),
            (
                "Le développement du tourisme estivale progresse.",
                "estivale",
                "estival",
            ),
            (
                "La maison étant crée en 1900, elle reste solide.",
                "crée",
                "créée",
            ),
            ("Il a payé vingt eros.", "eros", "euros"),
            ("Il veut ecore essayer.", "ecore", "encore"),
        ],
    );
}

#[test]
fn english_ally_adverbs() {
    let en = load("en");
    let gb = load("en-GB");

    clean(
        &en,
        &[
            "The model works spectrally, observationally, differentially, and gravitationally.",
            "We tested it nonparametrically, semiparametrically, combinatorially, and ergodically.",
            "The effects vary dimensionally, unidimensionally, spatiotemporally, and anisotropically.",
            "The findings hold econometrically, procedurally, adversarially, and managerially.",
            "They analyzed the system coaxially, correlationally, tensorially, functorially, and evidentially.",
            "It behaves diachronically, ahistorically, behaviorally, anesthetically, skeptically, paleontologically, and organizationally.",
        ],
    );
    clean(
        &gb,
        &[
            "The model works spectrally, observationally, differentially, and nonparametrically.",
            "It behaves behaviourally, anaesthetically, sceptically, palaeontologically, and organisationally.",
        ],
    );

    let first_choice = |reader: &Proofreader, examples: &[(&str, &str, &str)]| {
        let mut failures = Vec::new();
        for &(source, original, fix) in examples {
            let found = reader.check(source, &Options::default());
            if !found.iter().any(|d| {
                d.original == original && d.suggestions.first().map(String::as_str) == Some(fix)
            }) {
                failures.push(format!(
                    "{source:?}: expected first choice {original:?} → {fix:?}, got {found:?}"
                ));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    };

    first_choice(
        &en,
        &[
            ("It is normaly fast.", "normaly", "normally"),
            ("This is generaly true.", "generaly", "generally"),
            ("That is totaly clear.", "totaly", "totally"),
            ("It occurs naturaly here.", "naturaly", "naturally"),
            ("It was originaly built.", "originaly", "originally"),
            ("She personaly checked it.", "personaly", "personally"),
            ("It is legaly binding.", "legaly", "legally"),
            ("They work localy now.", "localy", "locally"),
            ("It is socialy accepted.", "socialy", "socially"),
            ("It was officialy launched.", "officialy", "officially"),
            ("They are financialy stable.", "financialy", "financially"),
            ("It decays spectraly.", "spectraly", "spectrally"),
            (
                "It was observationaly verified.",
                "observationaly",
                "observationally",
            ),
            (
                "Genes are differentialy expressed.",
                "differentialy",
                "differentially",
            ),
            ("It is basicly done.", "basicly", "basically"),
            ("We specificly tested this.", "specificly", "specifically"),
            ("It is economicly viable.", "economicly", "economically"),
            ("That is politicly sensitive.", "politicly", "politically"),
            ("She is musicly gifted.", "musicly", "musically"),
            ("It runs algorithmicly.", "algorithmicly", "algorithmically"),
            ("The chain mixes ergodicly.", "ergodicly", "ergodically"),
            ("They accidently deleted it.", "accidently", "accidentally"),
            ("He incidently mentioned it.", "incidently", "incidentally"),
            ("It is fundamently sound.", "fundamently", "fundamentally"),
            ("It will eventully converge.", "eventully", "eventually"),
            ("Basicly, the model works.", "Basicly", "Basically"),
            ("Logicly, this follows.", "Logicly", "Logically"),
            ("Typicly, it converges.", "Typicly", "Typically"),
            ("Normaly, we expect this.", "Normaly", "Normally"),
            ("Generaly, the results hold.", "Generaly", "Generally"),
            ("Specificly, we checked it.", "Specificly", "Specifically"),
            (
                "It was obsevationally verified.",
                "obsevationally",
                "observationally",
            ),
            ("The light splits sprectrally.", "sprectrally", "spectrally"),
            (
                "The genes are differntially expressed.",
                "differntially",
                "differentially",
            ),
            ("They spoke publically about it.", "publically", "publicly"),
            (
                "They reacted behaviourally.",
                "behaviourally",
                "behaviorally",
            ),
            ("They reacted sceptically.", "sceptically", "skeptically"),
            (
                "It acted anaesthetically.",
                "anaesthetically",
                "anesthetically",
            ),
            (
                "It was dated palaeontologically.",
                "palaeontologically",
                "paleontologically",
            ),
            (
                "It changed organisationally.",
                "organisationally",
                "organizationally",
            ),
        ],
    );
    first_choice(
        &gb,
        &[
            (
                "They reacted behaviorally.",
                "behaviorally",
                "behaviourally",
            ),
            ("They reacted skeptically.", "skeptically", "sceptically"),
            (
                "It acted anesthetically.",
                "anesthetically",
                "anaesthetically",
            ),
            (
                "It was dated paleontologically.",
                "paleontologically",
                "palaeontologically",
            ),
            (
                "It changed organizationally.",
                "organizationally",
                "organisationally",
            ),
        ],
    );

    // Non-adjectival -al / -ic nouns and invalid prefixes stay flagged.
    for bad in [
        "It works trially.",
        "It works animally.",
        "It works picnically.",
        "It works unlogically.",
        "It works unlegally.",
    ] {
        assert!(
            !en.check(bad, &Options::default()).is_empty(),
            "expected spelling diagnostic for {bad:?}"
        );
    }
}

#[test]
fn alphanumeric_prose_tokens_preserve_sentence_context_without_spelling_noise() {
    let en = load("en-US");
    let options = Options::default();

    // Valid academic sentences with alphanumeric tokens must remain quiet.
    for clean in [
        "The H2O molecule is polar.",
        "Elevated CO2 levels warm the atmosphere.",
        "This 3D model predicts the 20th percentile accurately.",
        "Our classifier achieved an F1 score of 0.92 with 50ms latency.",
    ] {
        let issues = en.check(clean, &options);
        assert!(
            issues.is_empty(),
            "expected no alerts for {clean:?}, got {issues:?}"
        );
    }

    // Grammar checks must still see across alphanumeric tokens instead of slicing the sentence.
    let grammar_cases = [
        ("The CO2 levels is rising.", "is"),
        ("The 3D models is accurate.", "is"),
        ("In the 20th century, she go to Paris.", "go"),
        ("The F1 scores is high.", "is"),
    ];
    for (sentence, bad_word) in grammar_cases {
        let issues = en.check(sentence, &options);
        assert!(
            issues
                .iter()
                .any(|d| d.kind == Kind::Grammar && d.original == bad_word),
            "expected grammar alert on {bad_word:?} in {sentence:?}, got {issues:?}"
        );
    }
}

#[test]
fn hyphenated_dictionary_and_vocabulary_entries_suppress_subpart_alerts() {
    let en = load("en-US");
    let fr = load("fr-FR");

    // Without vocabulary, a hyphenated coined compound flags its unknown sub-parts.
    let baseline = en.check(
        "The florb-xyzzy module and florb-xyzzy's API work.",
        &Options::default(),
    );
    assert!(
        baseline
            .iter()
            .any(|d| d.kind == Kind::Spelling && d.original == "florb")
            && baseline
                .iter()
                .any(|d| d.kind == Kind::Spelling && d.original == "xyzzy"),
        "expected sub-part spelling alerts before adding hyphenated term: {baseline:?}"
    );

    // Adding the whole hyphenated word to vocabulary suppresses sub-part alerts (including English 's).
    let mut en_opts = Options::default();
    en_opts.vocabulary.insert("florb-xyzzy");
    let after = en.check(
        "The florb-xyzzy module and florb-xyzzy's API work.",
        &en_opts,
    );
    assert!(
        after.is_empty(),
        "expected whole hyphenated vocabulary entry to suppress sub-parts, got {after:?}"
    );

    // French elision + hyphenated vocabulary entry suppresses sub-parts.
    let mut fr_opts = Options::default();
    fr_opts.vocabulary.insert("auto-xyzzy");
    let fr_after = fr.check("Nous utilisons l'auto-xyzzy aujourd'hui.", &fr_opts);
    assert!(
        fr_after.is_empty(),
        "expected French elided hyphenated vocabulary entry to suppress sub-parts, got {fr_after:?}"
    );

    // Dictionary-attested hyphenated words (including title-cased at sentence start and 's) remain quiet.
    for clean in [
        "Co-op members met yesterday.",
        "The co-op's budget was approved.",
    ] {
        let issues = en.check(clean, &Options::default());
        assert!(
            issues.is_empty(),
            "expected no alerts for hyphenated dictionary word in {clean:?}, got {issues:?}"
        );
    }

    for clean in [
        "Vis-à-vis de cette analyse, le résultat reste solide.",
        "Nous travaillons à Aix-en-Provence.",
    ] {
        let issues = fr.check(clean, &Options::default());
        assert!(
            issues.is_empty(),
            "expected no alerts for French hyphenated dictionary word in {clean:?}, got {issues:?}"
        );
    }
}

#[test]
fn psychology_affect_noun_is_not_flagged_as_effect() {
    let en = load("en-US");
    let options = Options::default();

    for clean in [
        "Participants reported higher positive affect and lower negative affect.",
        "Positive affect increased after the intervention.",
        "Patients exhibited flat affect and blunted affect during the interview.",
        "Depressed affect and low affect predicted withdrawal.",
        "High affect was recorded throughout the session.",
        "The affect heuristic shapes risk perception.",
        "The affect regulation strategy reduced stress.",
        "In affect theory, bodily states precede narration.",
        "The affect was flat during the clinical assessment.",
    ] {
        let issues = en.check(clean, &options);
        assert!(
            issues.iter().all(|d| d.rule != "en.affect-effect"),
            "did not expect en.affect-effect in {clean:?}, got {issues:?}"
        );
    }

    corrections(
        &en,
        &[
            (
                "A new policy came into affect in April.",
                "affect",
                "effect",
            ),
            (
                "This treatment had a strong affect on recovery time.",
                "affect",
                "effect",
            ),
            ("It had no affect on the outcome.", "affect", "effect"),
            ("There is a clear side affect here.", "affect", "effect"),
        ],
    );
}
