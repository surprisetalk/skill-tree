# research

A survey of open sources and prior work for skill-tree and sponge. Five
workflows made it. The first swept 9 lanes and found 247 leads. The second
checked the best leads at the primary source: it downloaded files, counted rows,
and quoted licences. The last three made
[Skill and qualification sources](#skill-and-qualification-sources). Counts
below are from that check unless marked "stated", which means the publisher's
count. The readme `TODO:` items hold the work.

## Verdict

- The largest new source is the Learning Commons Knowledge Graph. It holds
  standards for all 50 US states and DC in 4 subjects, plus 10,731 learning
  components. It is CC BY 4.0, and it downloads without an account.
- Open expert prerequisite edges are rare. Every open set holds a few hundred to
  a few thousand positive pairs. The LLM prereq stage stays the main edge
  source. The expert sets become seeds and a held-out test.
- The literature supports the current shape: cheap signals give candidate
  recall, and an LLM judge gives precision. GPT-4 zero-shot reached F1 0.78
  against expert labels on LectureBankCD. Human agreement tops out at about κ
  0.64–0.86.
- Graph versus space: keep the DAG as the source of truth. Use the embedding
  space for candidate retrieval, dedupe, and interest. A cosine score is
  symmetric, so it cannot hold "A comes before B". Sponge needs graph queries
  for a goal: closure, outer fringe, and "what blocks this goal".
- Learner modeling for sponge: Knowledge Space Theory, Math Academy, and FSRS
  give a small and proven design. See [Sponge](#sponge).

## Skill and qualification sources

The third workflow looked for sources that name skills, or that say how to test
them, for `decompose/library.json`. It swept national qualification registers,
occupational standards, licence tests, trade competitions, school curricula,
hobby awards, and research sets. A second agent then opened most sources that it
called useful. "Stated" and "sample" mark what was not counted in full.

- A qualifications framework (EQF, AQF, SCQF) holds levels, not skills. The
  skills sit in the registers and unit standards below it.
- Most registers name skills or give pass/fail criteria, and few give numbers.
  "According to procedure" is the usual criterion. The numbers sit in licence
  tests, building tolerance guides, and competition marking schemes.
- So no one source writes a library skill. A register says which skills exist; a
  tolerance source says what passes.
- Facts such as "4 mm in 2 m" can be read from any source that may be read. A
  source whose terms bar copying gives no text to the library.

### Open, and says what passes

| Source                                                                                                                                     | Holds                                                                                                    | Licence                                          | Access                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [FAA certification standards](https://www.faa.gov/training_testing/testing/acs)                                                            | Pilot, mechanic, and drone tests with limits: "Maintain altitude ±100 feet; maintain airspeed ±10 knots" | US government work                               | 26 PDFs                                                                            |
| [UFGS](https://legacy.wbdg.org/dod/ufgs)                                                                                                   | 682 building specifications. Tiled walls: 3 mm in 2.4 m. Also holds contractor duties, so filter         | US government work; none stated                  | [One 17 MB zip](https://legacy.wbdg.org/FFC/DOD/UFGS/UFGS_M.zip) of XML-like files |
| [Queensland](https://www.qbcc.qld.gov.au/sites/default/files/documents/guide-standards-tolerances.pdf) and NSW tolerance guides            | When house work is defective: a wall over 4 mm off vertical in any 2 m                                   | CC BY; not the Standards Australia parts         | 2 PDFs                                                                             |
| AC 43.13-1B, NASA-STD-8739.4A, USDA IMPS                                                                                                   | Aircraft repair, crimping and cables, meat cuts, each with numbers                                       | US government work; none stated                  | PDFs                                                                               |
| [Ukraine register](https://register.nqa.gov.ua/uk/standards)                                                                               | 600 professional standards, 10,724 qualifications                                                        | Footer says CC BY 4.0 and "all rights reserved"  | JSON at `/api/v1/public/professional-standards/`, then PDFs                        |
| Vietnam occupational standards                                                                                                             | Criteria per task. The welding file alone has 143 sets                                                   | Legal documents, outside copyright (second-hand) | One file per trade; no index found                                                 |
| [FEMA](https://rtlt.preptoolkit.fema.gov/Public/Combined) and [NWCG](https://www.nwcg.gov/training/nwcg-position-task-books-catalog) books | Task checklists for 111 and 100 emergency jobs                                                           | US government work; public domain (stated)       | PDFs                                                                               |
| [Army STP](https://armypubs.army.mil/ProductMaps/PubForm/STP.aspx)                                                                         | 169 manuals of task, conditions, and standards, which is the shape of a library skill                    | Approved for public release                      | The site's robots.txt bars crawling, so fetch by hand                              |
| [Open RN Nursing Skills](https://www.ncbi.nlm.nih.gov/books/NBK596735/)                                                                    | About 64 clinical checklists                                                                             | CC BY 4.0, less some figures                     | NCBI tar.gz                                                                        |
| [DVSA standards](https://www.gov.uk/government/collections/national-driving-and-riding-standards) and examiner guide DT1                   | Driving, riding, and cycling. 31 elements for cars                                                       | OGL 3.0                                          | JSON under `gov.uk/api/content/`                                                   |
| [BEHAVIOR-1K](https://github.com/StanfordVL/BEHAVIOR-1K)                                                                                   | 1,016 household chores, each with a checkable end state                                                  | MIT                                              | `bddl3/bddl/activity_definitions`                                                  |
| [Adventist Youth Honors](https://en.wikibooks.org/wiki/Adventist_Youth_Honors_Answer_Book)                                                 | 421 hobby and outdoor awards with requirements                                                           | CC BY-SA 4.0; the church's own rights unread     | MediaWiki API                                                                      |

### Open tests by occupation

The fourth workflow looked for tests like the FAA's: a named task, its
conditions, and a limit that an examiner checks. A fifth searched again for the
jobs that it missed. Each row below is open to reuse unless it says otherwise,
and a second agent opened it. US and state government works seldom state a
licence.

| Occupation                               | Source                                                                                                                                                                                                                                                | A limit that it states                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Pilot, instructor                        | [Australia Part 61 MOS](https://www.legislation.gov.au/F2014L01102/latest/text), schedules 2 and 8 (CC BY 4.0, 104 units); UK Regulation 1178/2011 (OGL)                                                                                              | Taxi within 1.5 m of the centreline; touch down within 120 m                 |
| Glider, balloon, parachute rigger        | [FAA Practical Test Standards](https://www.faa.gov/training_testing/testing/test_standards), 18 PDFs                                                                                                                                                  | Repair matches the original web within 0.25 inch                             |
| Helicopter with a hung load              | [Interagency Helicopter PTS](https://www.doi.gov/sites/default/files/uploads/Interagency_Helicopter_Pilot_Practical_Test_Standards_2015.pdf)                                                                                                          | Hold the load in a 10 ft circle, 3 ft up ±3 ft, for 2 of 3 minutes           |
| Drone pilot                              | Australia Part 101 MOS; NIST scoresheets                                                                                                                                                                                                              | Climb to 2 m, hover 10 s, land in the marked area                            |
| Air traffic controller                   | FAA Order JO 3120.4S, appendix B                                                                                                                                                                                                                      | Starts at 100 points and loses points per error                              |
| Helmsman, lifeboat, ship safety          | Coast Guard NVICs [2-02](https://rosap.ntl.bts.gov/view/dot/63862), 3-02, 5-00, and 1-02, on ROSAP; UK MSN 1862                                                                                                                                       | Hold the course within 3° for 15 minutes; don an immersion suit in 2         |
| Powerboat, yacht                         | Korea's licence scoring rules; Germany's SpFV annex 4                                                                                                                                                                                                 | Turn to within 10° of the ordered heading                                    |
| Diver                                    | NOAA Diving Standards and Safety Manual                                                                                                                                                                                                               | Swim 500 m in under 15 minutes. States 100 practical hours                   |
| Driver, motorcyclist                     | [Japan's skills test standard](https://www.npa.go.jp/laws/notification/koutuu/menkyo/menkyo20241022_023.pdf) (PDL 1.0); DVSA module 1                                                                                                                 | Ride the narrow beam in no less than 10 s                                    |
| Driving instructor                       | DVSA standards check form and part 2 test                                                                                                                                                                                                             | At most 6 driving faults, none serious                                       |
| Welder                                   | [Plate welder plan ST0852](https://www.skillsengland.education.gov.uk/media/qsnecffj/st0852_plate_welder_l3_correction-25032024.pdf); NASA PRC-0001; 49 CFR 192 C                                                                                     | Root height at most 4 mm to pass, 3 mm for distinction                       |
| Electronics assembler                    | NASA-STD-8739.2 (inactive)                                                                                                                                                                                                                            | A chip overhangs by at most 25% of its width                                 |
| Machinist                                | Taiwan 18500, class C                                                                                                                                                                                                                                 | 72 ±0.06 mm, in 4 hours                                                      |
| Plumber, HVAC technician                 | Taiwan 01600 and 00100                                                                                                                                                                                                                                | Hold 7.5 kg/cm² for 5 minutes with no leak                                   |
| Plasterer                                | English plans [ST0096](https://skillsengland.education.gov.uk/apprenticeships/st0096-v2-2?view=epa) and ST1385; UFGS 09 23 00                                                                                                                         | Set coat flat within 4 mm under a 2 m straight edge; 2 mm for distinction    |
| Painter, paper hanger                    | English plans ST0295 and ST1358                                                                                                                                                                                                                       | Cut in within 2 mm, and at most 2 mm onto the glass                          |
| Tiler, floor layer                       | English plans ST0368, ST0504, and ST1498; UFGS 09 30 10                                                                                                                                                                                               | Wall tiles plumb within 3 mm, joints within 2 mm                             |
| Bricklayer                               | English plans ST0095 and ST1334; [Taiwan masonry, classes B and C](https://darch.ntc.edu.tw/p/406-1030-5170,r218.php?Lang=zh-tw)                                                                                                                      | Plumb within 3 mm per metre                                                  |
| Carpenter, drywall installer             | English plans ST0264, ST0263, and ST0388                                                                                                                                                                                                              | Roof timbers cut within 2 mm; partitions plumb within 6 mm                   |
| Scaffolder                               | English plan ST0359; 29 CFR 1926.451                                                                                                                                                                                                                  | Width, bay, and lift height within 50 mm; gaps between planks at most 1 inch |
| Roofer, waterproofer                     | Japan's public timber works specification, 2025 (PDL 1.0); German training law, criteria only                                                                                                                                                         | Verge covers lap by at least 60 mm                                           |
| Steel fixer, groundworker, formworker    | English plans ST0271, ST0513, and ST0461                                                                                                                                                                                                              | Steel assembly length within 10 mm                                           |
| Plumber, insulator, bicycle mechanic     | English plans ST0303, ST0521, ST0333, and ST0622                                                                                                                                                                                                      | Pipe lengths within 2 mm; wheel true within 0.5 mm; 0.2 mm for distinction   |
| Garment maker, dressmaker                | English plan ST0846; Taiwan women's wear, [class C](https://fsd.cufa.edu.tw/var/file/5/1005/img/90/334016794.pdf) and class B                                                                                                                         | Checks match across a seam within 5 mm; garment within 1 cm of the pattern   |
| Blacksmith, pipe fitter, pattern maker   | [US Army Trade Tests](https://archive.org/details/tradetestsscient00chap), 1921, public domain                                                                                                                                                        | Grades each trade by time and defects                                        |
| Nursery and garden worker                | [Taiwan horticulture 13300 and landscaping 13600](https://jhort.ntc.edu.tw/p/406-1015-2964,r272.php?Lang=zh-tw)                                                                                                                                       | Air layer a branch in 1 hour, ring twice its width                           |
| Tractor driver                           | China's tractor test standard                                                                                                                                                                                                                         | Turn and return to the row within 30 cm                                      |
| Hotel room attendant                     | [Taiwan 21600, class C](https://www.tcvs.ilc.edu.tw/uploads/downloads/add_1631526386_tste5riJ0S.pdf)                                                                                                                                                  | Make a bed in 18 minutes; over 120 points lost fails                         |
| Special-needs teacher                    | [Discrete-trial teaching study](https://europepmc.org/article/PMC/PMC13638911) (CC BY)                                                                                                                                                                | 90% of steps right in three 5-minute sessions in a row                       |
| Lesson observer                          | World Bank Teach manual (CC BY)                                                                                                                                                                                                                       | Within 1 point of the master score on 8 of 10 elements                       |
| Singer                                   | Sung Performance Battery (CC BY), a research cut-off                                                                                                                                                                                                  | Pitch within 50 or 100 cents                                                 |
| Embalmer, funeral, pest control, glazier | Spanish and German training law                                                                                                                                                                                                                       | Criteria and exam hours only                                                 |
| Blaster                                  | 29 CFR 1926.909 and 1926.911, safety rules                                                                                                                                                                                                            | Wait 1 hour after a cap-and-fuse misfire                                     |
| Fibre splicer, plastic pipe joiner       | 7 CFR 1755.404; 49 CFR 192.285                                                                                                                                                                                                                        | Splice loss at most 0.2 dB                                                   |
| Insulation and air sealing               | [Standard Work Specifications](https://www.energy.gov/sites/prod/files/2014/01/f7/sws_singlefamily.pdf), 822 details                                                                                                                                  | Lap seams by 12 inches                                                       |
| Surveyor, stream gauger                  | NGS geodetic standards; USGS TM 3-A8 and 3-A19; NOAA HSSD                                                                                                                                                                                             | Levels close within 0.003√n ft                                               |
| Nuclear operator, radiation tech         | NRC job performance measures and NUREG-1021; DOE-HDBK-1122                                                                                                                                                                                            | Calculated volume of 15,175 gallons, −270 or +94                             |
| Soldier, field medic                     | [Expert Infantryman](https://home.army.mil/hawaii/download_file/view/911dc66b-6249-491e-9c1d-1c3d650b2cb6/728) and Field Medical Badge tests                                                                                                          | Assemble and check a pistol in 45 s; find 3 of 4 points in 3 hours           |
| Armed guard, police                      | DOE-STD-1245; 10 CFR 73 appendix H; NHTSA field sobriety manual                                                                                                                                                                                       | Draw and fire 2 rounds in 3 s                                                |
| Emergency physician                      | Two CC BY mastery checklists: cricothyrotomy, cardiac pacing                                                                                                                                                                                          | 26 of 27 steps; 28 of 30. One gives 30 minutes of practice to reach it       |
| Lab and spirometry technician            | 42 CFR 493 subpart I; 29 CFR 1910.1043; NIOSH 7400; malaria slide readers                                                                                                                                                                             | Glucose within 8% of the target                                              |
| Cook, butcher                            | [Taiwan knife-work cards](https://www.wdasec.gov.tw/News_Content.aspx?n=034F8DE6F36EDEDA&s=1C8A76FF42815909&sms=68B30ADBBCA59140); [butcher plan ST0078](https://skillsengland.education.gov.uk/media/7253/st0078_butcher_l2_apem.pdf); FDA Food Code | Shreds 0.2 to 0.4 cm wide and 4 to 6 cm long                                 |
| Food, grain, and seed inspector          | FDA standardization procedures; FGIS 4335.3 (1978); 7 CFR 201                                                                                                                                                                                         | Disagree with the standard on at most 12 items                               |
| Smoke reader                             | 40 CFR 60 appendix A-4, method 9                                                                                                                                                                                                                      | Read 25 black and 25 white plumes, each within a set error                   |
| Farrier                                  | English plan ST0172                                                                                                                                                                                                                                   | Trim a pair of front and a pair of hind feet in 45 minutes                   |
| Hunter, ski instructor, guide            | Bavaria JFPO § 14; EU 2019/907; Styria StBSpG-DVO § 8                                                                                                                                                                                                 | Climb 1,000 m on skis in 1 h 45 min                                          |
| Typist, court reporter, Morse            | CalHR; California Court Reporters Board; 47 CFR 13                                                                                                                                                                                                    | Four voices at 200 words a minute; 16 code groups a minute                   |
| Printer, digitizer                       | GPO QATAP 310.1; FADGI guidelines                                                                                                                                                                                                                     | Trim within 1/16 inch at level I                                             |

- England's assessment plans cover the most jobs: 712 approved apprenticeships,
  each with a plan and a typical duration in months, under the OGL. One keyless
  call lists them: `skillsengland.education.gov.uk/api/apprenticeshipstandards`
  (84 MB). About half the plan links give a PDF. The others give a page that
  loads its plan from `/apprenticeshipstandards/epatab?nodeId=`, so read that
  address too. A pattern scan of 709 plans found about 28 with a limit on the
  work, almost all in building and metal trades; the rest give criteria.
- Taiwan's practical test bank could be the widest measured source: its law puts
  exam questions outside copyright, and each trade has a drawing and a scoring
  sheet. The official bank, `techbank.wdasec.gov.tw`, timed out on each try. The
  papers above are school copies, some old.
- A limit must judge the person's work. Vehicle inspection rules, produce and
  egg grades, pasteurizer tests, backflow tests, track safety rules, and scale
  tolerances judge the thing instead, so 16 such or similar sources failed the
  check. They still help to write an inspector's skill.
- Read only, with good limits: crane tests (NCCCO, "within 1 minute and 30
  seconds"), British plant operators (CPCS, trench depth ±35 mm), British
  Columbia bricklaying (a point per millimetre), NIMS machining (±0.005 inch),
  dental boards (ADEX), truck-driving skills (AAMVA), state police firearms
  courses, detection dogs, lifeguards, faller and shearing tests, hair and nails
  by state, Japan's electrician defect rules, WAQTC concrete and soil
  checklists.
- No source gives practice time to competence as a series. Measured cases: the
  two checklists above, and 4 to 7 sessions to teach discrete trials. Other
  hours are legal minimums.
- A second search covered the jobs that the first one missed. Still nothing open
  to copy with a limit for: roof tiling, lift mechanics, potters, jewellers,
  stone carvers, shoemakers, musicians, dancers, stage crews, photographers,
  livestock keepers, sprayer operators, cashiers, shelvers, pickers, and
  process-plant operators. For classroom teachers there are only observer rules.
- Read only for those: Korea's skills competition sheets (stone within 1 mm,
  jewellery within 0.1 mm), the Piano Technicians Guild exam (80% a section),
  Japan's roof tile and scaffold contests, French CAP fashion papers (seams
  within 1 mm, non-commercial), 4-H ceramics sheets, Trinity music sheets
  (minimum tempos), a grafting contest, a beekeeper field exam, FFA tractor
  driving, and a USPS sorting test (95 of 100 cards in 8 minutes).
- Read only: Korea's
  [practical test papers](https://www.q-net.or.kr/cst006.do?id=cst00601&brdId=Q006&code=1204)
  cover several of those jobs, with the task, the drawing, the materials, and
  the time. The size error that disqualifies: plasterer 30 mm in 5 h 20 min,
  bricklayer 20 mm, paperhanger 20 mm (2 mm at a butt seam), formwork 10 mm,
  tiler 10 mm, potter 10 mm on 3 thrown pieces in 5 h 30 min, shoemaker 10 mm,
  painter 5 mm, jeweller 3 mm on a ring in 5 h. A lift mechanic's rope end
  stands 5 to 10 mm proud of its socket. The marks inside those limits are not
  published. All but the jeweller's bar copying, though `data.go.kr` lists the
  set as free of limits.
- Worth one more try: Taiwan's bank, for pest control.

### Open, and names skills

| Source                                                                                                                                             | Holds                                                                                                                       | Licence                                                 | Access                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [Ofqual register](https://find-a-qualification.services.ofqual.gov.uk/) (England, Northern Ireland)                                                | 305,158 units, 221,610 with learning outcomes: "Be able to saw cut to marked lines". Many are "Understand …" or management  | OGL 3.0 site footer; awarding bodies may claim the text | [Units.csv](https://downloads.find-a-qualification.services.ofqual.gov.uk/extracts/Units.csv), 116 MB |
| [Korea NCS elements](https://www.data.go.kr/data/15153033/fileData.do)                                                                             | 51,715 rows, each a verb phrase. The finest grain found                                                                     | No restriction                                          | CSV, no key                                                                                           |
| [Korea NCS units](https://www.data.go.kr/data/15083321/fileData.do)                                                                                | 13,442 units, each with a level and recommended training hours (median 40; set by the agency, not measured)                 | KOGL type 1 (attribution)                               | CSV in CP949, no key                                                                                  |
| [Korea NCS training](https://www.data.go.kr/data/15175394/fileData.do)                                                                             | 13,782 units with the equipment, materials, and rooms each needs; 12,666 with a goal sentence                               | No restriction                                          | CSV, 48 MB, no key                                                                                    |
| [RNCP](https://www.data.gouv.fr/datasets/repertoire-national-des-certifications-professionnelles-et-repertoire-specifique) (France)                | 5,190 active qualifications, 26,665 competence blocks, each with its exam format                                            | Licence Ouverte 2.0                                     | Daily XML zip                                                                                         |
| ROME 4.0 (France), JobTech (Sweden), OaSIS (Canada)                                                                                                | 20,088 competence rows; 6,784 skills; 4,991 main duties (2022; a 2025 set exists)                                           | Licence Ouverte; CC0; OGL Canada                        | CSV, JSON API, CSV                                                                                    |
| [German](https://www.gesetze-im-internet.de/gii-toc.xml) and Austrian training regulations                                                         | 306 German trades and 111 master exams; 195 Austrian regulations                                                            | Law, no copyright; CC BY 4.0                            | XML per law; RIS JSON API                                                                             |
| [Japan trade skill tests](https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/koyou_roudou/shokugyounouryoku/ability_skill/ginoukentei/syokusyu.html) | 112 PDFs with about 3,584 "can do" lines, and 57 industry files of ability standards                                        | PDL 1.0                                                 | PDF, XLS                                                                                              |
| ISCO-08 definitions                                                                                                                                | Tasks of 436 unit groups, with farm, craft, and elementary work. Good for grading coverage                                  | CC BY 4.0                                               | XLSX                                                                                                  |
| School curricula: Norway Grep, Sweden Skolverket, Japan jp-cos, England, Scotland benchmarks                                                       | 11,770 Norwegian aims; 1,235 Swedish subjects; art, craft, sport, and cooking, which US state sets mostly lack              | NLOD, CC0, CC BY 4.0, OGL, OGL                          | JSON APIs, Turtle, PDFs                                                                               |
| Small lists                                                                                                                                        | Wikibooks recipes (3,836), CDC milestones, NMC nursing procedures, amateur radio questions, CNCF exams, NHTSA EMS standards | Open, each with its own terms                           | HTML, PDF                                                                                             |
| [Maths prerequisite graph](https://zenodo.org/records/23451452)                                                                                    | 473 skills, 577 edges. A worksheet vendor made it; its method is unread                                                     | CC BY 4.0                                               | CSV                                                                                                   |

### Read only

The terms bar copying, or no terms were found. Use these to find skills and to
grade the library.

- Criteria for trades, in bulk: Indonesia SKKNI (40,308 units, API), South
  Africa SAQA (15,699 unit standards; bars sale for profit), Estonia
  Kutseregister (13,050 competences, XML), Poland ZRK (20,887 records, API),
  Finland ePerusteet (3,575 units, API), Czechia NSK (1,448; each criterion
  names its check), Turkey MYK (678), Trinidad (1,422), Pakistan NAVTTC (476),
  Kenya CDACC (406), Nepal CTEVT (433), Bangladesh NSDA (399), Mozambique CNQP
  (220), Canada Red Seal (56 trades), Netherlands SBB, Spain INCUAL, Chile,
  Mexico CONOCER, Peru, Argentina, Quebec, Bulgaria, Hong Kong, India ITI,
  China.
- New Zealand, NZQA: 12,457 unit and skill standards with numbered criteria, one
  PDF each. The site is CC BY 4.0, but its copyright page excepts unit
  standards: they may be cited and used for reference, and any other use needs
  permission.
- Kazakhstan has 715 standards, but its user agreement bars automated reading.
- Australia, `training.gov.au`: units after 2011 are CC BY-ND, so the library
  cannot adapt their text. The site was down for maintenance on both tries; its
  bulk route is unread.
- Measured: WorldSkills Europe marking schemes ("1414 mm ±0.9"), Korean skills
  competition tasks (8,965 posts), City & Guilds manuals ("tenon accurately
  marked out within 1 mm"), NREMT and nurse aide skill sheets, RSTC diving,
  EFESC chainsaw, FIG gymnastics, IACS shipbuilding, ESA soldering, and the
  tolerance guides of Western Australia, Ontario, British Columbia, and
  Singapore.
- Everyday and hobby: Scouting America (145 badges), Swim England, Washington's
  Life Skills Inventory, 4-H and FFA judging, coffee championships, WHO ICF and
  ICATUS (lists of daily activities, for coverage), CMS Section GG.
- JAVADA publishes Japan's practical trade tests, but bars copying and limits
  viewing to Japan. Nobody opened them.

### Blocked

A person may be able to open these; scripts get a 403, a timeout, or a login.
Nobody worked around a block.

- UK National Occupational Standards (`ukstandards.org.uk`): its robots.txt bars
  Claude's crawler and AI training, and no reuse terms were found. The
  data.gov.uk entry has no file and links to a dead address.
- Worth a browser visit: Singapore SkillsFuture, Philippines TESDA, India NQR,
  New Zealand and Victoria tolerance guides, NHBC Standards, US Marine Corps
  Training and Readiness manuals, Coast Guard STCW assessments, FP-24 road
  specifications, the ATUS activity list.
- Needs a key or an agreement: Korea NCS criteria (`data.go.kr` key; the signup
  form lists Korean nationals and businesses only), Croatia HKO, CompetentNL,
  WGU skills library, CASE Network, Ego-Exo4D.
- Sold or members only: NFPA, AWS, SkillsUSA, NCCCO, DACUM charts, BICSc.
- wikiHow bars AI use without a contract.
- No answer: Colombia SENA, Uganda, Rwanda, Nigeria, Ghana, Namibia, Mauritius,
  Ethiopia, Slovakia, Lithuania, Romania, Denmark AMU, Iceland, Italy Atlante,
  Sri Lanka, Iran, Cyprus, Malta.

### GitHub and Hugging Face

Searched by keyword through both APIs; the files named under "Use" were opened.

- Use, for `minutes` and `chance`:
  [CaptainCook4D](https://github.com/CaptainCook4D/annotations) (MIT). 384
  filmed attempts at 24 recipes, 350 steps, each with 5 or more timings of clean
  runs: peel a garlic clove, median 41 s, range 4 to 111 s. 2,574 labelled
  mistakes by kind: order, technique, preparation, measurement, missing step,
  timing, temperature. Many mistakes were scripted, so their rate is not a
  natural one.
- Use, for prerequisites and evidence:
  [Marble](https://github.com/withmarbleapp/os-taxonomy) (ODbL data, CC BY-SA
  text). About 1,800 primary-school topics and 3,800 prerequisite links, each
  link with a reason, each topic with evidence such as "Answer any single-digit
  addition fact within 3 seconds". Only 62 topics have a number with a unit. No
  trades.
- Use, for names: [Subskills](https://github.com/ihvou/subskills-taxonomy) (CC
  BY 4.0), 554 techniques in 22 sports with a learning order. No pass criteria.
- Non-commercial: [COIN](https://github.com/coin-dataset/annotations) (CC
  BY-NC), 11,827 videos of 180 everyday and trade tasks with timed steps, such
  as tiling, arc welding, and drawing blood; the videos are edited, so the times
  run short. [MyFixit](https://github.com/rub-ksv/MyFixit-Dataset) (CC
  BY-NC-SA), iFixit repair steps with the tool for each. Assembly101 and
  EPIC-KITCHENS (CC BY-NC).
- Read only:
  [Ego4D Goal-Step](https://github.com/facebookresearch/ego4d-goalstep) (MIT
  code and labels; the goals link to wikiHow), timed cooking steps. OpenPI (MIT)
  tracks what each wikiHow step changes, so wikiHow's bar applies.
- Rejected: GO2ABROAD SOP (143,729 "verified" procedures filled from a
  template), GDPval (desk work), job-advert skill sets, robot demonstrations,
  quiz banks.
- Neither site returned a series of practice time to competence.

### Rejected

DQR (levels of names only), Canada's Skills and Competencies Taxonomy, OPM
MOSAIC, and CanMEDS (abstract traits), CINTERFOR (links to national sources),
VUSSC, HEART Jamaica, VETA Tanzania, EPIC-KITCHENS verbs, Tabiya (an old ESCO
copy), Open Syllabus, BJCP, ETF DARYA.

### Not reached

- Registers: Armenia, Georgia, Serbia, North Macedonia, Bosnia, Montenegro,
  Albania, Kosovo, Moldova, Belarus, Azerbaijan; Zambia, Zimbabwe, Malawi, and
  French-speaking Africa; Uruguay, Ecuador, Paraguay, Dominican Republic,
  Guatemala, Costa Rica; the Gulf states; Cambodia, Laos, Myanmar, Mongolia.
- Kinds of source: manufacturer installation manuals, open trade textbooks
  (BCcampus answers 403), Wikiversity, studies of practice time to competence,
  and standard times per task (MTM). The last two would replace guessed
  `practice_minutes` and `minutes`.
- Awards: dance, martial arts, climbing, sailing, riding, chess.

## Ingest

| Source                                                                                 | Holds                                                                                                            | Counts                                                                                                                         | Ordering                                                                                                                                                                                         | Licence                                                                                                                        | Access                                                                                                                                               |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Learning Commons KG](https://github.com/learning-commons-org/knowledge-graph) v1.16.0 | US state standards (math, ELA, science, social studies), learning components, IM curriculum, Eedi misconceptions | 311,901 nodes: 274,314 standard items, 10,731 learning components (6,596 math, 4,135 ELA), 8,117 misconceptions. 547,541 edges | `buildsTowards` 757 (Coherence Map, CCSS math), `hasChild` hierarchy, `hasStandardAlignment` 28,273 (state → CCSS crosswalk), `supports` 154,131 (component → standard), `properties.gradeLevel` | CC BY 4.0 on every row, with a row-level `attributionStatement`. The docs say the Coherence Map is CC0, but its rows say CC BY | `curl -LO https://cdn.learningcommons.org/knowledge-graph/v1.16.0/exports/{nodes,relationships}.jsonl` (363 MB + 623 MB). The version is in the path |

## Eval only

These sets measure the prereq and difficulty stages. Their licences or
provenance keep their rows out of a build.

| Source                                                                       | Use                                                                                                     | Counts                                                                                                                 | Licence                                                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [LectureBank, LB2, LectureBankCD](https://github.com/Yale-LILY/LectureBank)  | Precision and recall of LLM prereq edges                                                                | 2,555 positive expert pairs in 4 topic sets (NLP/ML 208 + 322, CV 199, BIO 99 topics)                                  | None stated. Do not redistribute                                            |
| [Junyi Academy](https://pslcdatashop.web.cmu.edu/DatasetInfo?datasetId=1198) | Prereq edges against crowd labels. Difficulty bands against 26M real attempts                           | 837 exercises, 1,131 annotated pairs (`Prerequisite_avg`, `Similarity_avg`, `Difficulty_avg`), 25.9M log rows (stated) | Non-commercial. Needs a DataShop login                                      |
| [Lichess puzzles](https://database.lichess.org/)                             | A model of empirical difficulty: Glicko `Rating` and `RatingDeviation` per item, fit from real attempts | 6,157,341 puzzles (stated), 307 MB zst                                                                                 | CC0                                                                         |
| [Wordbank](https://langcog.github.io/wordbank-datapage/data.html)            | Word-by-age norms for a kids' vocabulary deck                                                           | unknown                                                                                                                | Mostly CC BY. Some datasets are CC BY-NC, so filter on the `license` column |
| [CEFR-J](https://github.com/openlanguageprofiles/olp-en-cefrj)               | Language level anchors                                                                                  | 7,799 words A1–B2, 170 levelled grammar items (of 500 rows)                                                            | Free for commercial use with citation. The Octanove C1/C2 file is CC BY-SA  |
| [HSK 3.0](https://github.com/ivankra/hsk30)                                  | Chinese level anchors                                                                                   | 11,092 words, 3,000 characters, 624 grammar rows. Levels 1–6, 7–9                                                      | MIT over a PRC government source of unclear status                          |

## Blocked on a key or request

| Source                                                                                                     | Why it matters                                                                                                     | Blocker                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| [Australian Curriculum v9](https://www.australiancurriculum.edu.au/machine-readable-australian-curriculum) | F–10 in JSON-LD and RDF, CC BY 4.0                                                                                 | Scootle hosts return 403 to scripts, so a browser download is the only route. The National Literacy Learning Progressions are CC BY-NC |
| [UT Austin Open Ed Graph](https://mapping.oden.utexas.edu/projects/open-ed-graph)                          | Expert `has-prerequisite-of` edges between high-school math micro-outcomes. Also College Algebra, Accounting, STEM | Email request. CC BY                                                                                                                   |
| [Credential Engine Registry](https://credentialengineregistry.org/)                                        | 396,681 envelopes. CTDL-ASN frameworks                                                                             | Reads by CTID work without a key. The licence for bulk use is a Developer Agreement, and paid tiers start at $15k/yr (stated)          |

## Rejected

| Source                                                                    | Reason                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ESCO-PrereqSkill                                                          | Inverse `isEssentialSkillFor` from ESCO, which skill-tree already ingests. Its edges are skill → knowledge topic, not learning order. No licence                        |
| SkillDAG (HF)                                                             | LLM-agent tool skills, with LLM-written edges                                                                                                                           |
| MathlibGraph, Metamath, Stacks Project                                    | Formal proof dependencies, not learning order                                                                                                                           |
| Wikidata P4967 "prerequisite"                                             | 466 statements, mostly noise ("posthumous edition" → "death")                                                                                                           |
| O\*NET CTDL-ASN frameworks                                                | Same content as O\*NET, which skill-tree already ingests. Hierarchy only                                                                                                |
| NICE Framework v2.2                                                       | Role → knowledge membership, no order. No licence statement                                                                                                             |
| SFIA 9                                                                    | Licence forbids product use without a paid licence                                                                                                                      |
| XES3G5M                                                                   | A KC tree with no prereq edges. Chinese. Data licence unread (Google Drive)                                                                                             |
| OpenStax                                                                  | Table of contents only. The calculus bundle is CC BY-NC-SA                                                                                                              |
| Khan Academy API                                                          | `/api/v1/topictree` returns 410                                                                                                                                         |
| LinkedIn, Coursera, Workday, ALEKS, IXL, Math Academy graphs              | Closed. Their designs are public, their data is not                                                                                                                     |
| Kuperman AoA                                                              | The primary download is dead. The only copy is a 2,614-word CC BY-NC subset                                                                                             |
| CEFR descriptors, Jump$tart, Lexile, EFCamDat, English Vocabulary Profile | Non-commercial, permission-only, or proprietary                                                                                                                         |
| Cert Atlas `required_certification` edges                                 | Only 67 of 119 free-text names resolve to one exam. An exam-to-exam edge says nothing about which objective needs which, so it seeds noise. The objectives still ingest |

## Design lessons

### Edge types

Keep each relation in its own column. Do not put all of them into "prereqs".

- **Prerequisite**: "learn A before B". The strict DAG. Only these edges enter a
  goal closure.
- **Broader**: hierarchy (`hasChild`, ESCO broader, XES3G5M KC routes). A
  broader edge in the closure pulls in a whole subtree. The XES3G5M paper and
  SkillDAG both name this mixing as a source of wrong closures.
- **Similar**: symmetric. It is useful when a learner stalls (KnowLP) and for
  interest-based selection. The embeddings already give it, so it needs no
  stored column.
- **Encompasses** (Math Academy): a weight from 0 to 1. It says what share of
  practice on B also practices A. It moves review credit, not order. Math
  Academy sets these weights by hand, only on direct and key prereq edges. Its
  book publishes the rules but no formula.

Junyi labels prerequisite, similarity, and difficulty as three separate scores
per pair. The Coherence Map splits `buildsTowards` (directional) from
`relatesTo` (symmetric). Only directional edges enter the DAG.

### Graph versus space

- A cosine score is symmetric, and a prerequisite relation is not. Order
  embeddings, box embeddings, and hyperbolic cones can encode a partial order.
  They need training labels, they lose hand edits, and they cannot explain a
  path. Use them only to predict edges for new nodes
  ([Vendrov 2016](https://arxiv.org/abs/1511.06361),
  [shadow cones](https://arxiv.org/pdf/2305.15215)). Poincaré embeddings fit
  trees, but skill graphs have many parents.
- Knowledge Space Theory: a prerequisite DAG defines a quasi-ordinal knowledge
  space. A learner state is a downset, the set of mastered skills. The outer
  fringe holds the skills not yet mastered whose prereqs are all mastered. ALEKS
  teaches from the outer fringe and reports about 93% success there
  ([Falmagne et al.](https://arxiv.org/pdf/1511.06757)).
- A learner vector can share the embedding space for interest ranking. Deep IRT
  shows that a latent learner vector is equivalent to multidimensional IRT.

### Building the prereq graph

- Signals from the literature, ranked: RefD link asymmetry is cheap but needs a
  link graph. Textbook and course order works where ordered text exists.
  Embedding scores give high recall at low precision (ACE: recall 1.00,
  precision 0.46 on UCD). LLM judges give the best precision (GPT-4o-mini RAG:
  precision 0.87, F1 0.72)
  ([ACE, JEDM](https://jedm.educationaldatamining.org/index.php/JEDM/article/download/737/218),
  [CGLLM](https://arxiv.org/pdf/2402.14293)).
- Extract per section, merge globally, then detect cycles (K12-KGraph). This
  matches the current embed → tag → dedupe → prereq → cycle-break order.
- Run a transitive reduction on the final graph. The Mathlib import DAG loses
  17.5% of its edges to it. A goal closure is computed, not stored.
- Active learning for strict partial orders gets labels by deduction: a positive
  label implies transitive positives, and a negative label implies negatives
  ([Liang 2018](https://arxiv.org/pdf/1801.06481)). A review tool shows pairs in
  rank order and skips the implied ones.
- Store a source and a confidence on each edge. Sponge can then weight an expert
  seed above an LLM pick, and learner logs can re-weight edges later (PSI-KT
  learns a shared graph from all learners' answers).
- Without full ground truth, evaluate on learner outcomes. ACE ranks pairs into
  deciles and checks that learners who know A do better on B than a matched
  control (R 0.88 in the top decile, 0.64 in the bottom).
- Report edge precision and recall. Do not report set similarity: in the
  ESCO-PrereqSkill paper, BERTScore hid per-edge errors.

### Taxonomy merges

- Match in stages: authoritative crosswalks first (ESCO–O\*NET, ISCO–SOC,
  Learning Commons `hasStandardAlignment`), then embedding top-k, then an LLM
  judge. Unmatched nodes stay separate
  ([Snijder 2024](https://ojs.aaai.org/index.php/AAAI-SS/article/view/31208)).
- Learning Commons scores state → CCSS matches by the Jaccard overlap of shared
  learning components. Stage `dedupe` can use the same signal.
- Keep the source URI on every node. CASE, CTDL-ASN, Open Badges 3.0, and RSD
  all name a competency by a persistent URI, so a kept URI makes export free.

### Difficulty anchors beyond K-12

Ready level scales: DigComp (8), EQF (8), SFIA (7, closed), ACGME Milestones
(5), Skills England (2–7), CEFR (A1–C2), HSK (1–9), JLPT (N5–N1, unofficial). An
empirical scale beats an expert scale where one exists: Lichess ratings,
Wordbank age norms, Junyi attempt logs, NAEP percent-correct by grade. Note: the
CDC 2022 milestones use the 75th percentile, and older checklists use the 50th,
so two age-normed sources can disagree for a false reason.

### Licences

Sources differ per row. The Learning Commons docs say that a combined build must
keep each source's attribution and must not apply one licence to all of it.
Blockers for commercial use: Junyi (NC), EdNet (CC BY-NC), Australian literacy
progressions (CC BY-NC), OpenStax calculus (BY-NC-SA), MOOCCubeX (GPL-3.0,
removed), SFIA. Skills England requires its logo on any derived product.

## Sponge

The mechanisms below need only `skills.tsv` and one answer log.

1. **Goal → frontier.** Take the transitive prereq closure of the goal skills,
   remove the mastered skills, and teach from the outer fringe in band order.
   This is Math Academy's layering rule and ALEKS's outer fringe.
2. **Two layers of state.** `card_state(learner, card, D, S, last_review)`
   answers "when to review". `skill_mastery(learner, skill, score, speed)`
   answers "what next". Math Academy joins them through the graph.
3. **Memory model: FSRS-6.** It has 21 default weights and about 40 lines of
   arithmetic: R(t,S) = (1 + f·t/S)^(−w20), with f = 0.9^(−1/w20) − 1, so that
   R(S,S) = 0.9
   ([The Algorithm](https://github.com/open-spaced-repetition/awesome-fsrs/wiki/The-Algorithm)).
   ts-fsrs and py-fsrs are MIT, and fsrs-rs is BSD-3. No Elm port was found, so
   a hand port is the cheap route. FSRS-7 (34 weights, a fast and a slow trace)
   exists in code but is undocumented, and ts-fsrs v6 is in beta.
4. **Mastery model: Elo per skill.** Use one step per answer, with the
   difficulty band as the item prior. Duolingo's Birdbrain uses this shape, and
   Elo performs about as well as logistic regression. In pyKT, AKT beats the
   much simpler simpleKT by only about 0.5%, and a small user base cannot feed a
   deep model. BKT with prereq-propagated priors beats deep models when data is
   sparse (LearnOpt).
5. **Credit through the graph (FIRe).** A pass on B gives implicit credit to the
   skills B encompasses, multiplied along the edge weights, and the credit fades
   along partial edges. A fail on A penalizes the skills that encompass A. An
   early rep is discounted. If a learner's speed on a skill is below 1, implicit
   credit stops for that skill and it gets explicit reviews. The book gives no
   constants, so sponge must choose its own.
6. **Placement diagnostic.** A correct answer credits the skill's prereqs. A
   wrong answer debits its postreqs. Before the diagnostic, compress the graph:
   a skill counts as covered when it has an ancestor and a descendant within 3
   edges. Math Academy places learners with 20–60 questions out of 500+ topics.
7. **Target accuracy.** Pick items near 50% for diagnosis and near 80–85% for
   practice.
8. **Stalls.** After two failures on the same point, review the key prereqs. If
   no prereq path moves, offer a similar skill.
9. **Interest.** No source models interest as a first-class sequencing signal,
   and no open dataset joins interests to answer history. Weight the fringe
   ranking by goal and interest, with the `topics` and `occupations` columns as
   the vocabulary. Sponge must collect this data itself.
10. **Log from day one:** learner, card, skill ids, timestamp, a 1–4 grade,
    response time, and elapsed time since the last review. Math Academy
    discounts slow correct answers.
11. **Gaps in Anki and Knewton.** Anki has no card dependencies, and its users
    suspend cards by hand. Knewton failed partly because its engine was opaque.
    So show the path to the goal.
12. **Benchmark.** srs-benchmark uses a time-split protocol. Keep a trivial
    baseline in the suite: on same-day reviews, an AVG baseline beats some FSRS
    versions.

## Open gaps

- No machine-readable curriculum was found for Ontario, Singapore, New Zealand,
  IB, China, or Germany.
- No open phonics scope and sequence, and no Dolch/Fry list with a clear
  licence. No structured CDC milestone feed: the checklists exist only as HTML
  and PDF.
- The ACM survey "Prerequisite Relation Learning: A Survey and Outlook" (doi
  10.1145/3733593) has a dataset table that this survey did not read.
- Leads that were found but not checked: SciConPreq (303 concepts), MOOCRadar
  (5,600 concepts, flat), Eedi NeurIPS 2020 (CC BY-NC-ND), PSI-KT code
  (AGPL-3.0), and catalog scrapers for UCI, Stanford, and CMU.
