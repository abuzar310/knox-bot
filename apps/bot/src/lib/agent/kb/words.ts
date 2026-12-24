// The words the knowledge base folds together (fold.ts). Data only: grow it from the questions nobody could answer, and
// raise FOLD_VERSION, so the saved entries are indexed again.

/** goes up with every change here or in fold.ts */
export const FOLD_VERSION = 1;

/** English and Hinglish words that say nothing about the subject, question words among them */
export const STOP_WORDS = `
a an and any are as at be been but by can could did do does for from get gets getting got give had has have he her here him his how i if im in is it its just know let like
make me my need no not of on or our out please pls plz put say see she should so some someone tell than that the their them then there these they this to too up us use used using
want was way we what whats when where which who why will with work would you your about after all also am because before into only want wants able again
ka ki ke ko kaa kii ne se me mein main mai mera meri mere mujhe muje mujhko hum hame hamen tum tumhe aap aapka apna apni apne ye yeh wo woh vo jo to toh bhi hi na nahi nahin nai mat
hai hain he h hu hun hoon ho hoga hogi hoge hota hoti hote hona tha thi the raha rahi rahe rha rhi rhe gaya gayi gya gyi jata jati jaata jaati jaye jaaye
kya kyu kyun kyon kaise kese kaisa kaisi kaun kon kis kisko kisi koi kuch kuchh kaha kahan kidhar kab par pe per aur ya yaar bhai bro sir plzz batao bata btao bolo chahiye chaiye sakta sakte sakti skta skte skti
kar karo karna karne karu karun karun karen kare karta karte krna krne kro kru krte karke krke liye lie wala wali wale abhi ab phir fir
`;

/** one line per meaning; every word on it becomes the first one */
export const SAME_MEANING = `
verify verification verified verifi verifai varify
rule rules niyam niyamon kanoon guideline
role roles rol rank
level lvl xp leveling
channel channels chanel chenal
server sarvar guild discord
member members sadasya
ban banned bans
unban unbanned
mute muted timeout chup
warn warning warnings chetavani
appeal apeal appeals
report shikayat complain complaint complaints
help madad sahayata support
join joining joined shamil judna jud judne judo
leave chhodna chodna chhod
invite invites invitation bulana bulao
friend friends dost doston dosto
event events tournament tourney tournaments match
time timing timings samay taim baje schedule
start shuru chalu begin starting
end khatam khtm finish
money paisa paise coins coin currency sikke
earn kamana kamaye kamau kamaun kamate
buy kharidna kharide kharid purchase
price cost kitne kitna kimat daam
free muft
prize inaam inam reward rewards
win jeet jitna jeetna jeete winner winners
giveaway giveaways
name naam username nickname nick
change badalna badlu badle badale badal badlo chenj edit
picture photo pic pfp avatar tasveer dp
color colour rang
music gaana gana song songs gaane gane sangeet
voice vc awaz awaaz call
play bajana baja bajao bajaye khelna khele khel khelo
game games
bot bots
message messages msg msgs sandesh
delete remove hatana hatao hata nikalo
language bhasha
moderator mod mods staff admin admins
owner malik
private niji secret
ticket tickets
apply application applications aavedan recruit recruitment
link links url
ip address
post posting share daalna dalna daal dal
promote promotion advertise advertising advert ads ad self-promo promo
image images meme memes
open khulta kholna khol khulega
password pasword
lost bhul bhool forgot
error problem issue dikkat samasya masla
create banana banaye banao bana made
birthday janamdin janmadin bday
suggest suggestion suggestions sujhav idea ideas
age umar umra
unlock access milega milta mil milegi milna
map maps
reset wipe
mod-app modapp
key keys chabi chaabi
`;
