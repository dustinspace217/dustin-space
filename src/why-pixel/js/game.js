// The game as text. The page shows this text, so its comments are written for visitors.
(function (WP) {
	"use strict";
	WP.GAME_SOURCE = `// SNAKE, written for a computer that exists only on this page.

const UP = 1;  const RIGHT = 2;  const DOWN = 3;  const LEFT = 4;
const EMPTY = 0;  const SNAKE = 1;  const FOOD = 2;  const DIGIT = 3;
const HEIGHT = 14;                 // the field is 16 squares wide and 14 high
const SQUARES = 224;               // 16 times 14
const PACE = 1050;                 // how long to wait between two moves

var screen[256] at 0x400;          // the picture: one bit for every dot
var key at 0x500;                  // the key just pressed, 0 if there is none

data stepX    = [0, 0, 1, 0, -1];  // how far up, right, down, left go sideways
data stepY    = [0, -1, 0, 1, 0];  // and how far they go downwards
data opposite = [0, DOWN, LEFT, UP, RIGHT];

data pictures = [                  // every 1 is a lit dot, one picture per line
	0b0000, 0b0000, 0b0000, 0b0000, 0, 0, 0, 0,            // nothing
	0b0110, 0b1111, 0b1111, 0b0110, 0, 0, 0, 0,            // a piece of snake
	0b0110, 0b1001, 0b1001, 0b0110, 0, 0, 0, 0,            // food
	0b0111, 0b0101, 0b0101, 0b0101, 0b0111, 0, 0, 0,       // 0
	0b0010, 0b0110, 0b0010, 0b0010, 0b0111, 0, 0, 0,       // 1
	0b0111, 0b0001, 0b0111, 0b0100, 0b0111, 0, 0, 0,       // 2
	0b0111, 0b0001, 0b0111, 0b0001, 0b0111, 0, 0, 0,       // 3
	0b0101, 0b0101, 0b0111, 0b0001, 0b0001, 0, 0, 0,       // 4
	0b0111, 0b0100, 0b0111, 0b0001, 0b0111, 0, 0, 0,       // 5
	0b0111, 0b0100, 0b0111, 0b0101, 0b0111, 0, 0, 0,       // 6
	0b0111, 0b0001, 0b0010, 0b0010, 0b0010, 0, 0, 0,       // 7
	0b0111, 0b0101, 0b0111, 0b0101, 0b0111, 0, 0, 0,       // 8
	0b0111, 0b0101, 0b0111, 0b0001, 0b0111, 0, 0, 0        // 9
];

var body[256];                     // the squares the snake lies on, in order
var taken[SQUARES];                // 1 for every square with snake on it
var score[3];                      // the three digits of the score
var x;  var y;                     // where the head is
var head;  var tail;               // where the snake begins and ends in the list
var direction;                     // where the snake is going
var turn;  var nextTurn;           // the keys waiting to be obeyed
var growing;                       // how many squares the snake still has to grow
var food;                          // the square with the food
var chance = 12345;                // a scrambled number that decides where food appears
var steps;                         // how many moves were made so far

fn stamp(spot, picture, rows) {                        // copy a small picture onto the screen
	var word = spot >> 2;                              // the group of 16 dots to change
	var shift = 12 - ((spot & 3) << 2);                // how far to slide the picture in it
	var from = picture << 3;                           // where the picture starts in the list
	var until = from + rows;                           // where the picture ends in the list
	while (from < until) {                             // go through the picture row by row
		screen[word] = (screen[word] & ~(15 << shift)) | (pictures[from] << shift); // draw this row: a 1 is a dot that is on, a 0 one that is off
		word = word + 4;                               // go one row down on the screen
		from = from + 1;                               // take the next row of the picture
	}
}

fn drawSquare(square, picture) {                       // draw one square of the field
	stamp(128 + ((square & 240) << 2) + (square & 15), picture, 4); // draw this square of the field
}

fn showScore() {                                       // draw the three digits of the score
	stamp(16, DIGIT + score[0], 5);                    // draw the hundreds
	stamp(17, DIGIT + score[1], 5);                    // draw the tens
	stamp(18, DIGIT + score[2], 5);                    // draw the ones
}

fn addPoint() {                                        // count one point
	var place = 2;                                     // start with the last digit
	while (score[place] == 9) {                        // a 9 becomes 0 and carries over
		score[place] = 0;                              // this digit starts again at 0
		place = place - 1;                             // and the digit before it goes up
	}
	score[place] = score[place] + 1;                   // one point more
	showScore();                                       // show the new score
}

fn placeFood() {                                       // choose a free square for the food
	food = SQUARES;                                    // no square chosen yet
	while (food >= SQUARES || taken[food]) {           // try until the square is free
		chance = chance ^ (chance << 7);               // scramble the number
		chance = chance ^ (chance >> 9);               // scramble it more
		chance = chance ^ (chance << 8);               // and once more
		food = chance >> 8;                            // part of it names a square
	}
	drawSquare(food, FOOD);                            // show the food
}

fn listen() {                                          // wait a moment and watch the keyboard
	var wait = PACE;                                   // start counting down
	while (wait) {                                     // until the time is up
		if (key) {                                     // a key was pressed
			chance = (chance + wait) | 1;              // the exact moment changes where all later food appears
			if (turn == 0) { turn = key; }             // remember the key for the next move
			else { nextTurn = key; }                   // a quick second key waits for the move after it
			key = 0;                                   // ready for another key
		}
		wait = wait - 1;                               // a little less time left
	}
}

fn steer() {                                           // obey the key that was pressed
	if (turn >= UP && turn <= LEFT && turn != opposite[direction]) { // an arrow key, and not straight back
		direction = turn;                              // the visitor turned the snake
	}
	turn = nextTurn;                                   // the second key is next in line
	nextTurn = 0;                                      // and its place is free again
}

fn dropTail() {                                        // take away the last piece of the snake
	var last = body[tail];                             // the square at the end of the snake
	taken[last] = 0;                                   // it is free again
	drawSquare(last, EMPTY);                           // wipe it from the screen
	tail = (tail + 1) & 255;                           // the piece before it is the new end
}

fn move() {                                            // move one square; the answer is 0 when the game is over
	steer();                                           // obey the visitor's key, if there was one
	steps = steps + 1;                                 // count the moves
	x = (x + stepX[direction]) & 15;                   // go sideways; past the edge is the other side
	y = y + stepY[direction];                          // go up or down
	if (y < 0) { y = HEIGHT - 1; }                     // out at the top, in at the bottom
	if (y == HEIGHT) { y = 0; }                        // out at the bottom, in at the top
	if (growing) { growing = growing - 1; }            // growing: the end stays where it is
	else { dropTail(); }                               // otherwise the end moves along
	var square = (y << 4) + x;                         // the number of the new square
	if (taken[square]) { return 0; }                   // the snake bit itself
	head = (head + 1) & 255;                           // the snake has a new front
	body[head] = square;                               // remember where it is
	taken[square] = 1;                                 // this square now has snake on it
	drawSquare(square, SNAKE);                         // draw the new front of the snake
	if (square == food) {                              // the snake found the food
		addPoint();                                    // the score goes up
		growing = growing + 1;                         // it will be one square longer
		if (((head - tail) & 255) == SQUARES - 1) { return 0; } // the field is full: a perfect game
		placeFood();                                   // new food somewhere else
	}
	return 1;                                          // the game goes on
}

fn newGame() {                                         // set everything up
	var i = 0;                                         // count from the first group of dots
	while (i < 256) { screen[i] = 0; i = i + 1; }      // wipe the screen
	i = 0;                                             // count again, now the squares
	while (i < SQUARES) { taken[i] = 0; i = i + 1; }   // no snake anywhere
	i = 28;                                            // the last row of dots above the field
	while (i < 32) { screen[i] = 0xFFFF; i = i + 1; }  // draw the line under the score
	score[0] = 0;  score[1] = 0;  score[2] = 0;        // the score starts at 0
	showScore();                                       // show it
	x = 3;  y = 6;                                     // the snake starts here
	direction = RIGHT;                                 // and goes to the right
	turn = 0;  nextTurn = 0;                           // no key is waiting
	head = 0;  tail = 1;                               // the snake has no squares yet
	growing = 4;                                       // it grows to 4 squares at the start
	placeFood();                                       // put the first food on the field
}

fn gameOver() {                                        // flash, then wait for a key
	var flashes = 5;                                   // an odd number, so it ends swapped
	while (flashes) {                                  // flash the field
		var i = 32;                                    // start below the score
		while (i < 256) { screen[i] = ~screen[i]; i = i + 1; } // swap light and dark: the game is over
		listen();                                      // leave it like this for a moment
		flashes = flashes - 1;                         // one flash is done
	}
	turn = 0;                                          // forget the keys pressed until now
	while (turn == 0) { listen(); }                    // wait until any key starts a new game
}

fn main() {                                            // the program starts here
	while (1) {                                        // play again and again
		newGame();                                     // set everything up
		while (move()) { listen(); }                   // move, wait, move, wait, until the game is over
		gameOver();                                    // flash, then wait for a key
	}
}
`;
})(globalThis.WP ??= {});
