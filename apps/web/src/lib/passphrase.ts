/** 1,024 short and common words: each of a passphrase's is ten bits nobody can guess, so five make fifty. */
export const WORDS = `
  able acid acorn actor adapt admit adult agile ahead aisle alarm album alert alley almond alpine amber ample anchor angle ankle apple april apron arch
  arena armor arrow artist ash aspen atlas attic aunt autumn avenue awake axis bacon badge badger bagel baker bakery balcony ballad ballet bamboo banana
  banjo banner barley barn barrel basil basin basket beach beacon beaver bed beef beetle bell belt bench berry bicycle birch bird biscuit bison blanket
  blazer blend bloom blossom blue board boat bolt bonfire bonus book boot border bottle boulder bounce bowl box bracket branch brass bread breath breeze
  brick bridge bright brisk bronco bronze brook broom brush bubble bucket buckle budget buffalo bugle builder bulb bundle burger bus butter button buzz
  cabbage cabin cable cactus cake camel camera camp canal candle candy canoe canvas canyon cape captain caramel caravan carbon cargo carpet carrot cart
  castle cat cedar celery cello cement cereal chain chair chalk channel chapel chapter charm cheese cherry chess chest chicken chimney chisel choir
  cider cinema circle citrus city civic clam clarinet clay clever cliff climb clock cloth cloud clover club coach coast cobalt cobbler cocoa coconut
  coffee coin collar color comet comic comma compass concert copper coral corn corner cottage cotton couch country courage court cousin cover crab
  cradle crane crater crayon cream creek crest cricket crisp crown cruise crystal cube cup cupboard curious curtain cushion custard cycle dairy daisy
  dance dawn deck deer delta denim dentist depot desert desk detail dial diamond diary dinner discover dish distant dock doctor dolly dolphin domain
  donkey donut door dove dragon drawer dream dress drift drum duck dune dusk dust dynamo eager eagle early earth easel east easy echo edge editor eight
  elbow elder elm ember emerald empty energy engine enjoy equal errand escort evening event exact exit extra fabric factory fair falcon family fancy
  farm fast feast feather fence fern ferry festival fiber fiddle field fig film finch finger fire fish flag flame flannel flask fleet flint float flock
  floor flour flower flute foam focus fog folder forest fork fossil fountain fox frame freckle fresh friend frog frost fruit funnel gadget galaxy
  gallery garage garden garlic gate gather gentle geyser giant ginger giraffe glacier glad glass globe glove glow glue goat gold golf goose gorilla
  grain grand granite grape graph grass gravel gravy great green grill grocer grove guest guide guitar gulf habit hammer hammock hamster harbor harp hat
  hawk hazel heart hedge helmet herb hero heron hiker hill hinge history hobby hockey holiday hollow honey hood hook horizon horn horse hotel hour house
  human humble hundred hunter hut ice icicle idea igloo inch index indigo ink inlet insect iris iron island ivory ivy jacket jaguar jam jar jazz jeans
  jelly jersey jewel jigsaw jogger join jolly journal journey judge juggle juice jumbo jungle junior jury kayak keen kettle key kilt kind king kiosk
  kite kitten kiwi knight knit knot koala label ladder lagoon lake lamb lamp laptop large laser laugh laundry lava lawn layer leader leaf leather ledge
  lemon lentil letter level library light lilac lily lime linen lion liquid list lively lizard lobby lobster local locker log lotus lucky lunar lunch
  lyric machine magic magnet mango manor maple marble march margin marina market maroon mask match meadow medal melody melon memory menu merry metal
  meteor middle milk mill mineral minnow mint minute mirror mist mitten mixer model modern moment monkey month moon moose morning mosaic moss motor
  mountain mouse muffin mural museum mushroom music mustard myth napkin narrow nation nature navy neat nectar needle neon nest net neutral nickel night
  nimble noble noodle north notebook novel number nurse nutmeg oak oasis oat ocean octopus office olive omelet onion onward opal open opera orange orbit
  orchard orchid order organ orient otter outer oval oven owl oxygen oyster paddle page paint palace palm panda panel panther paper parade parcel park
  parrot parsley party pasta pastry patch path patio patrol pattern pave peach peacock peanut pear pearl pebble pedal pelican pen pencil penguin pepper
  perfect piano pickle picnic picture pigeon pillow pilot pine pink pipe pirate pistachio pizza plain planet plank plant plate plaza plum pocket poem
  poet polar polish pond pony popcorn poplar poppy porch portrait potato pottery powder prairie present pretty prism prize puddle puffin pulley pumpkin
  puppet purple puzzle pyramid quail quarry quartz queen quick quiet quill quilt quiz rabbit raccoon race radar radio radish raft rail rain raisin ranch
  rapid raven ready recipe record reef relay remote rescue resort rhythm ribbon rice ridge ring ripple river road robin robot rocket rodeo roof room
  rooster root rope rose round royal ruby rug ruler rumble runner rural rustic saddle safari sail salad salmon salt sample sand sandal satin sauce sauna
  savory scarf scene school science scooter scout screen scroll sculptor season second seed segment sequel serene seven shadow shallow shark sheep shelf
  shell shelter sheriff shield ship shirt shore short shovel shuttle signal silent silk silver simple singer siren sister sketch skill sky sleigh slice
  slipper slope smart smile smooth snack snail snow soap soccer social sock sofa solar solid sonnet soup south spark sparrow spice spider spinach spiral
  sponge spoon sport spring spruce square squid squirrel stable stadium stage stamp star station statue steady steam steel stem step stereo stone stool
  storm story stove straw stream street string studio sturdy subway sugar suitcase summer summit sunny sunset surf swan sweater swift swing symbol syrup
  table tablet tailor talent tango target tavern teacher teapot temple tennis tent terrace theater thimble thistle thread thunder ticket tiger timber
  toast tomato topaz torch tortoise tower town tractor trail train travel tray treasure tree trend triangle trio trombone trophy trout truck trumpet
  trunk tulip tuna tundra tunnel turkey turnip turtle tuxedo twig twin umbrella uncle under unicorn uniform union upper urban useful valley vanilla
  vapor vase vast vault velvet vendor verse vessel vest view village vine vinyl violet violin visit vivid voice volcano volume voyage waffle wagon
  walnut walrus water wave wax weather weaver west whale wheat wheel whisper whistle white wide willow wind window winter wisdom wizard wolf wonder wood
  wool world wreath writer yacht yard yarn yellow yogurt young zebra zero zest zigzag zinc zone
`
  .trim()
  .split(/\s+/);

/** How many words a suggested passphrase has. */
const SUGGESTED = 5;

/** Five words, each drawn alike from the browser's own random source: there are a power of two of them, a mask of the low bits, so that no word is likelier. */
export const suggestPassphrase = (): string => [...crypto.getRandomValues(new Uint16Array(SUGGESTED))].map((n) => WORDS[n & (WORDS.length - 1)]).join(" ");
